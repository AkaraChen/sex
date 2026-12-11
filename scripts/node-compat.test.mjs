import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";

assert.ok(!("bun" in process.versions), "node-compat.test.mjs must run under Node.js, not Bun");

// Bun 1.4 uses isolated node_modules per workspace, so resolve workspace dependencies from
// the workspaces that declare them (apps/sex and packages/search) via Node's exports resolver.
const requireFromApp = createRequire(new URL("../apps/sex/package.json", import.meta.url));
const requireFromSearch = createRequire(new URL("../packages/search/package.json", import.meta.url));

function resolveWorkspaceUrl(specifier) {
  const resolver =
    specifier.startsWith("@searxng-js/searchkit") || specifier.startsWith("@searxng-js/searxng")
      ? requireFromSearch
      : requireFromApp;
  return pathToFileURL(resolver.resolve(specifier)).href;
}

function importWorkspace(specifier) {
  return import(resolveWorkspaceUrl(specifier));
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") reject(new Error("server did not bind to a port"));
      else resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

describe("package exports resolve to dist/ under Node", () => {
  const expected = [
    ["@searxng-js/searchkit", "/packages/searchkit/dist/index.js"],
    ["@searxng-js/searchkit/testing", "/packages/searchkit/dist/testing.js"],
    ["@searxng-js/sex-local", "/packages/local/dist/index.js"],
    ["@searxng-js/sex-local/host", "/packages/local/dist/host.js"],
    ["@searxng-js/sex-local/client", "/packages/local/dist/client.js"],
    ["@searxng-js/sex-parse", "/packages/parse/dist/index.js"],
    ["@searxng-js/sex-search", "/packages/search/dist/index.js"],
  ];

  for (const [specifier, suffix] of expected) {
    test(`${specifier} resolves to ${suffix}`, async () => {
      const resolved = resolveWorkspaceUrl(specifier);
      const normalized = resolved.replaceAll("\\", "/");
      assert.ok(normalized.endsWith(suffix), `expected ${resolved} to end with ${suffix}`);
      assert.ok(!normalized.includes("/src/"), `resolved path must not point to src/: ${resolved}`);
      const mod = await importWorkspace(specifier);
      assert.ok(Object.keys(mod).length > 0);
    });
  }
});

describe("@searxng-js/searchkit", async () => {
  const { createSearch, SearchError, tavily } = await importWorkspace("@searxng-js/searchkit");
  const { createMockProvider } = await importWorkspace("@searxng-js/searchkit/testing");

  test("createSearch with createMockProvider returns fixtures and handles fallback", async () => {
    const search = createSearch({ provider: createMockProvider() });
    const ok = await search.web.search({ query: "node compat", limit: 2 });
    assert.equal(ok.provider, "mock");
    assert.equal(ok.results.length, 2);

    const failing = createMockProvider({ id: "primary", outcomes: [{ type: "error", code: "network" }] });
    const backup = createMockProvider({ id: "backup" });
    const fallbackSearch = createSearch({ provider: failing, fallback: [backup] });
    const res = await fallbackSearch.web.search({ query: "fallback" });
    assert.equal(res.provider, "backup");
    assert.deepEqual(res.warnings, [{ code: "fallback_used", provider: "backup" }]);

    const authFail = createMockProvider({ id: "auth-fail", outcomes: [{ type: "error", code: "auth" }] });
    const untouched = createMockProvider({ id: "untouched" });
    await assert.rejects(
      () => createSearch({ provider: authFail, fallback: [untouched] }).web.search({ query: "no-fallback" }),
      (err) => err instanceof SearchError && err.code === "auth",
    );
    assert.equal(untouched.calls.length, 0);
  });

  test("adapter executes through ky with custom fetch transport", async () => {
    const provider = tavily({
      apiKey: "test-key",
      fetch: async () =>
        Response.json({
          results: [{ url: "https://example.com/", title: "Example", content: "snippet", score: 0.8 }],
          usage: { credits: 1 },
          request_id: "req-1",
        }),
    });
    const res = await createSearch({ provider }).web.search({ query: "ky" });
    assert.equal(res.results[0]?.url, "https://example.com/");
    assert.equal(res.results[0]?.snippet, "snippet");
  });
});

describe("@searxng-js/sex-local", async () => {
  const { LocalError, LocalService, createClient } = await importWorkspace("@searxng-js/sex-local");
  const { StartServerError, registerEmbedded, resolveBinary, startServer } =
    await importWorkspace("@searxng-js/sex-local/host");
  const clientMod = await importWorkspace("@searxng-js/sex-local/client");

  assert.equal(clientMod.createClient, createClient);

  let dir;
  let stub;
  let httpServer;
  let baseUrl;

  const STUB = `#!/usr/bin/env node
import { createServer } from "node:http";
const args = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
const port = Number(value("--port"));
const token = value("--token");
if (args.includes("--exit-early")) process.exit(2);
const server = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200);
    res.end("ok");
    return;
  }
  if (req.headers.authorization !== "Bearer " + token) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: false, error: "unauthorized" }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ success: true, data: { markdown: "# stub" } }));
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
server.listen(port, "127.0.0.1", () => console.error("stub listening on " + port));
`;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "sex-local-node-"));
    stub = join(dir, "firecrawl-local");
    await writeFile(stub, STUB);
    await chmod(stub, 0o755);

    httpServer = createServer(async (req, res) => {
      if (req.url === "/health") {
        res.writeHead(200);
        res.end("ok");
        return;
      }
      if (req.headers.authorization !== "Bearer secret") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ success: false, error: "unauthorized" }));
        return;
      }
      const body = await readBody(req);
      if (body.includes('"slow"')) await new Promise((resolve) => setTimeout(resolve, 200));
      if (body.includes('"bad"')) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ success: false, error: "Invalid URL", code: "BAD_REQUEST" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { markdown: "# node-ok" } }));
    });
    baseUrl = await listen(httpServer);
  });

  after(async () => {
    await closeServer(httpServer);
    await rm(dir, { recursive: true, force: true });
  });

  test("startServer spawns stub, streams output, speaks Bearer token, and stops cleanly", async () => {
    const lines = [];
    const server = await startServer({ binaryPath: stub, onOutput: (line) => lines.push(line) });
    assert.ok(server.url.startsWith("http://127.0.0.1:"));
    const res = await fetch(`${server.url}/v2/scrape`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com" }),
    });
    assert.deepEqual(await res.json(), { success: true, data: { markdown: "# stub" } });
    await server.stop();
    assert.equal(await server.exited, 0);
    assert.ok(lines.some((line) => line.includes("stub listening on")));
  });

  test("early exit and missing binary fail quickly with StartServerError", async () => {
    await assert.rejects(
      () => startServer({ binaryPath: stub, args: ["--exit-early"], timeoutMs: 2000 }),
      (err) => err instanceof StartServerError && err.message.includes("exited with code 2"),
    );

    const startedAt = Date.now();
    await assert.rejects(
      () => startServer({ binaryPath: join(dir, "missing-bin"), timeoutMs: 10_000 }),
      (err) => err instanceof StartServerError,
    );
    assert.ok(Date.now() - startedAt < 2000, "missing binary should fail immediately on spawn error");
  });

  test("createClient and LocalService handle success, HTTP errors, timeouts, aborts, and cooldown", async () => {
    const client = createClient({ baseUrl, token: "secret" });
    const ok = await client.scrape({ url: "https://example.com" });
    assert.equal(ok.data?.markdown, "# node-ok");

    await assert.rejects(
      () => client.scrape({ url: "https://example.com", bad: true }),
      (err) => err instanceof LocalError && err.status === 400 && err.code === "BAD_REQUEST",
    );

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => client.scrape({ url: "https://example.com" }, { signal: controller.signal }),
      (err) => err instanceof LocalError && err.status === 499 && err.code === "TIMEOUT",
    );

    const timedService = new LocalService({ url: baseUrl, token: "secret", timeoutMs: 50 });
    const timedClient = await timedService.client();
    await assert.rejects(
      () => timedClient.scrape({ url: "https://example.com", slow: true }),
      (err) => err instanceof LocalError && err.status === 499 && err.code === "TIMEOUT",
    );

    const unreachable = createClient({ baseUrl: "http://127.0.0.1:9", token: "secret" });
    await assert.rejects(
      () => unreachable.scrape({ url: "https://example.com" }),
      (err) => err instanceof LocalError && err.code === "LOCAL_UNAVAILABLE",
    );

    const cooling = new LocalService({ binaryPath: stub, args: ["--exit-early"], timeoutMs: 500 });
    for (let i = 0; i < 3; i++) await cooling.warmup().catch(() => {});
    await assert.rejects(
      () => cooling.warmup(),
      (err) => err instanceof StartServerError && err.message.includes("failed starts"),
    );
    await cooling.close();
  });

  test("registerEmbedded extracts binary via node:fs/promises readFile", async () => {
    const bytes = new TextEncoder().encode("#!/bin/sh\necho embedded\n");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const embeddedSource = join(dir, "embedded-source");
    const cacheDir = join(dir, "xdg-cache");
    await writeFile(embeddedSource, bytes);

    const prevCache = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = cacheDir;
    try {
      registerEmbedded("1.0.1-test", sha256, embeddedSource);
      const extractedPath = await resolveBinary();
      assert.ok(extractedPath.startsWith(cacheDir));
      assert.deepEqual(new Uint8Array(await readFile(extractedPath)), bytes);
    } finally {
      if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevCache;
    }
  });
});

describe("@searxng-js/sex-parse", async () => {
  const { Parser, ParserError, ParserTimeoutError, ParserUnavailableError } =
    await importWorkspace("@searxng-js/sex-parse");

  let dir;
  let ok;
  let bad;
  let slow;
  let jsCli;

  const nodeScript = (body) => `#!/usr/bin/env node\n${body}\n`;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "sex-parse-node-"));
    const write = async (name, body) => {
      const path = join(dir, name);
      await writeFile(path, nodeScript(body));
      await chmod(path, 0o755);
      return path;
    };
    ok = await write(
      "ok",
      `const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks).toString("utf8");
const at = process.argv.indexOf("--filename");
console.log(JSON.stringify({ markdown: "input=" + input + " name=" + process.argv[at + 1], warnings: [{ code: "x", message: "warned" }] }));`,
    );
    bad = await write("bad", `console.error("boom"); process.exit(3);`);
    slow = await write("slow", `setTimeout(() => {}, 5000);`);
    jsCli = join(dir, "cli.js");
    await writeFile(jsCli, `console.log(JSON.stringify({ markdown: "from js", warnings: [] }));`);
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("parses stdin bytes, reports errors/timeouts, and runs .js CLI even with empty PATH", async () => {
    const parsed = await new Parser({ path: ok }).parse({
      bytes: new TextEncoder().encode("hello"),
      filename: "report.docx",
    });
    assert.equal(parsed.markdown, "input=hello name=report.docx");
    assert.deepEqual(parsed.warnings, ["warned"]);

    await assert.rejects(
      () => new Parser({ path: bad }).parse({ bytes: new Uint8Array(), filename: "a.docx" }),
      (err) => err instanceof ParserError && err.message.includes("code 3") && err.message.includes("boom"),
    );

    await assert.rejects(
      () => new Parser({ path: slow, timeoutMs: 100 }).parse({ bytes: new Uint8Array(), filename: "scan.pdf" }),
      (err) => err instanceof ParserTimeoutError,
    );

    await assert.rejects(
      () => new Parser({ path: join(dir, "nope") }).parse({ bytes: new Uint8Array(), filename: "a.pdf" }),
      (err) => err instanceof ParserUnavailableError,
    );

    const prevPath = process.env.PATH;
    process.env.PATH = "";
    try {
      const fromJs = await new Parser({ path: jsCli }).parse({ bytes: new Uint8Array(), filename: "a.pdf" });
      assert.equal(fromJs.markdown, "from js");
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });
});

describe("@searxng-js/sex-search", async () => {
  const { createClient } = await importWorkspace("@searxng-js/searxng");
  const searchkit = await importWorkspace("@searxng-js/searchkit");
  const { ProviderBackend, SearchBackendError, SearchChain, Searxng, SearxngBackend, searchWeb, withSearxngFallback } =
    await importWorkspace("@searxng-js/sex-search");

  let server;
  let baseUrl;
  let queries = [];

  before(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      queries.push({ q: url.searchParams.get("q") ?? "", categories: url.searchParams.get("categories") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            {
              url: "https://a.test/",
              title: "<em>Alpha</em>",
              content: "content of Alpha",
              category: "general",
              engine: "x",
              engines: ["x"],
              positions: [1],
              score: 1,
              template: "default",
              parsed_url: null,
            },
            {
              url: "https://a.test/",
              title: "Alpha again",
              content: "dup",
              category: "general",
              engine: "x",
              engines: ["x"],
              positions: [2],
              score: 0.9,
              template: "default",
              parsed_url: null,
            },
            {
              url: "https://b.test/",
              title: "Beta",
              content: "content of Beta",
              category: "news",
              engine: "x",
              engines: ["x"],
              positions: [3],
              score: 0.8,
              template: "default",
              parsed_url: null,
            },
          ],
        }),
      );
    });
    baseUrl = await listen(server);
  });

  after(async () => {
    await closeServer(server);
  });

  test("searchWeb works with @searxng-js/searxng client on Node", async () => {
    queries = [];
    const client = createClient({ baseUrl });
    const { data, warnings } = await searchWeb(client, {
      query: "test",
      includeDomains: ["a.test", "b.test"],
      excludeDomains: ["c.test"],
      tbs: "qdr:h",
      country: "us",
    });
    assert.equal(queries.length, 2);
    assert.deepEqual(
      queries.map((q) => q.q),
      ["test -site:c.test site:a.test", "test -site:c.test site:b.test"],
    );
    assert.equal(data.web?.length, 2);
    assert.equal(data.web?.[0]?.title, "Alpha");
    assert.ok(warnings.some((w) => w.includes("qdr:h")));
    assert.ok(warnings.some((w) => w.includes("country")));

    queries = [];
    const news = await searchWeb(client, { query: "headline", sources: ["news"] });
    assert.equal(queries[0]?.categories, "news");
    assert.equal(news.data.news?.[0]?.snippet, "content of Alpha");
  });

  test("ProviderBackend, SearchChain, SearxngBackend, and withSearxngFallback work on Node", async () => {
    const backend = new ProviderBackend(
      searchkit.tavily({
        apiKey: "k",
        fetch: async () =>
          Response.json({
            results: [{ url: "https://t.test/", title: "Tavily", content: "the snippet", score: 0.9 }],
            usage: { credits: 1 },
            request_id: "r1",
          }),
      }),
      5_000,
    );

    const failingBackend = {
      id: "down",
      async search() {
        throw new SearchBackendError("down", 503);
      },
    };
    const searxng = new Searxng({ url: baseUrl });
    const chain = new SearchChain(withSearxngFallback([failingBackend, backend], new SearxngBackend(searxng)));
    assert.deepEqual(chain.ids, ["down", "tavily", "searxng"]);

    const res = await chain.search({ query: "test", country: "us" });
    assert.equal(res.provider, "tavily");
    assert.equal(res.data.web?.[0]?.url, "https://t.test/");
    assert.ok(res.warnings.some((w) => w.includes("down failed and the search moved to tavily")));
    assert.ok(res.warnings.some((w) => w.includes("country")));
    await searxng.close();
  });
});
