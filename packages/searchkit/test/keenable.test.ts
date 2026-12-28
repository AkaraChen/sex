import { expect, test } from "bun:test";
import { createSearch, type FetchTransport, keenable, SearchError } from "../src/index.ts";
import { createMockProvider } from "../src/testing.ts";

function errorOf(promise: Promise<unknown>): Promise<SearchError> {
  return promise.then(
    () => {
      throw new Error("Expected promise to reject with SearchError");
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(SearchError);
      return error as SearchError;
    },
  );
}

test("maps request parameters, X-API-Key header, results, requestId, and credits usage", async () => {
  const seen: {
    url?: string;
    method?: string;
    apiKey?: string | null;
    contentType?: string | null;
    body?: unknown;
  } = {};

  const fetch: FetchTransport = async (request) => {
    seen.url = request.url;
    seen.method = request.method;
    seen.apiKey = request.headers.get("x-api-key");
    seen.contentType = request.headers.get("content-type");
    seen.body = await request.json();
    return Response.json({
      id: "srh_storm-delta-stone-frame-beer-bell-tog-hoot",
      query: "post-training quantization LLM",
      mode: "pro",
      results: [
        {
          id: "srh_storm-delta-stone-frame-beer-bell-tog-hoot.1",
          title: "Quantization of Large Models",
          url: "https://arxiv.org/abs/2611.00286",
          snippet: "We study post-training quantization of large language models.",
          published_at: "2026-10-30T00:00:00Z",
          acquired_at: "2026-11-03T08:57:22Z",
        },
        {
          id: "srh_storm-delta-stone-frame-beer-bell-tog-hoot.2",
          title: "No Snippet Page",
          url: "https://example.org/no-snippet",
        },
      ],
      usage: {
        sku: "search.pro",
        amount: 1,
        credits: 1,
        paid: false,
      },
    });
  };

  const search = createSearch({ provider: keenable({ apiKey: "keen_test_key", fetch }) });
  const response = await search.web.search({ query: "post-training quantization LLM", limit: 3 });

  expect(seen.url).toBe("https://api.keenable.ai/v1/search");
  expect(seen.method).toBe("POST");
  expect(seen.apiKey).toBe("keen_test_key");
  expect(seen.contentType).toBe("application/json");
  expect(seen.body).toEqual({
    query: "post-training quantization LLM",
    max_results: 3,
  });

  expect(response.provider).toBe("keenable");
  expect(response.usage).toEqual({ unit: "credits", value: 1 });
  expect(response.warnings).toEqual([]);
  expect(response.attempts).toHaveLength(1);
  expect(response.attempts[0]?.outcome).toBe("success");
  expect(response.results).toHaveLength(2);
  expect(response.results[0]).toMatchObject({
    url: "https://arxiv.org/abs/2611.00286",
    title: "Quantization of Large Models",
    snippet: "We study post-training quantization of large language models.",
    provenance: {
      provider: "keenable",
      sourceUrl: "https://arxiv.org/abs/2611.00286",
      requestId: "srh_storm-delta-stone-frame-beer-bell-tog-hoot",
    },
  });
  expect(response.results[1]).toMatchObject({
    url: "https://example.org/no-snippet",
    title: "No Snippet Page",
    provenance: {
      provider: "keenable",
      sourceUrl: "https://example.org/no-snippet",
      requestId: "srh_storm-delta-stone-frame-beer-bell-tog-hoot",
    },
  });
  expect(response.results[1]?.snippet).toBeUndefined();
});

test("uses default limit 5 and caps excess results to requested limit", async () => {
  let seenBody: Record<string, unknown> | undefined;
  const fetch: FetchTransport = async (request) => {
    seenBody = (await request.json()) as Record<string, unknown>;
    return Response.json({
      id: "srh_cap-test",
      query: "default limit",
      mode: "pro",
      results: Array.from({ length: 6 }, (_, i) => ({
        title: `Hit ${i + 1}`,
        url: `https://example.com/${i + 1}`,
        snippet: `Snippet ${i + 1}`,
      })),
    });
  };

  const search = createSearch({ provider: keenable({ apiKey: "keen_test", fetch }) });
  const response = await search.web.search({ query: "default limit" });
  expect(seenBody?.max_results).toBe(5);
  expect(response.results).toHaveLength(5);
  expect(response.usage).toBeNull();
});

test("handles omitted optional fields and empty results without falling back", async () => {
  const backup = createMockProvider({ id: "backup" });
  const fetch: FetchTransport = async () =>
    Response.json({
      query: "no hits",
      mode: "pro",
      results: [],
    });

  const search = createSearch({
    provider: keenable({ apiKey: "keen_test", fetch }),
    fallback: [backup],
  });
  const response = await search.web.search({ query: "no hits" });
  expect(response.provider).toBe("keenable");
  expect(response.results).toEqual([]);
  expect(response.usage).toBeNull();
  expect(response.warnings).toEqual([]);
  expect(backup.calls).toHaveLength(0);
});

test("maps site and exclude_domains independently and combined, refusing multiple includeDomains", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const fetch: FetchTransport = async (request) => {
    bodies.push((await request.json()) as Record<string, unknown>);
    return Response.json({ id: "srh_domains", results: [] });
  };

  const search = createSearch({ provider: keenable({ apiKey: "keen_test", fetch }) });

  await search.web.search({ query: "docs", includeDomains: ["arxiv.org"] });
  await search.web.search({ query: "docs", excludeDomains: ["pinterest.com", "quora.com"] });
  await search.web.search({
    query: "docs",
    includeDomains: ["github.com"],
    excludeDomains: ["medium.com"],
  });

  expect(bodies).toEqual([
    { query: "docs", max_results: 5, site: "arxiv.org" },
    { query: "docs", max_results: 5, exclude_domains: ["pinterest.com", "quora.com"] },
    { query: "docs", max_results: 5, site: "github.com", exclude_domains: ["medium.com"] },
  ]);

  const err = await errorOf(search.web.search({ query: "docs", includeDomains: ["a.example", "b.example"] }));
  expect(err.code).toBe("unsupported_option");
  expect(bodies).toHaveLength(3);
});

test("surfaces provider warnings from warning string and non-empty warnings array", async () => {
  const responses: Array<Record<string, unknown>> = [
    { id: "srh_w1", results: [], warning: "Query was fetched directly" },
    {
      id: "srh_w2",
      results: [],
      warnings: [{ code: "deprecated_parameter", path: "/safety_mode", message: "use moderation" }],
    },
    { id: "srh_w3", results: [], warnings: [] },
  ];

  let idx = 0;
  const search = createSearch({
    provider: keenable({
      apiKey: "keen_test",
      fetch: async () => Response.json(responses[idx++]),
    }),
  });

  expect((await search.web.search({ query: "one" })).warnings).toEqual([
    { code: "provider_warning", provider: "keenable" },
  ]);
  expect((await search.web.search({ query: "two" })).warnings).toEqual([
    { code: "provider_warning", provider: "keenable" },
  ]);
  expect((await search.web.search({ query: "three" })).warnings).toEqual([]);
});

test("validates adapter configuration", () => {
  expect(() => keenable({ apiKey: "" })).toThrow(SearchError);
  expect(() => keenable({ apiKey: "bad key" })).toThrow(SearchError);
  expect(() => keenable({ apiKey: "keen_test", extra: true } as never)).toThrow(SearchError);
});

test("maps 401, 402, and 403 to non-transient auth without fallback", async () => {
  for (const status of [401, 402, 403]) {
    const backup = createMockProvider({ id: "backup" });
    const fetch: FetchTransport = async () =>
      Response.json({ error: { code: "auth_error", message: "denied" } }, { status });

    const search = createSearch({
      provider: keenable({ apiKey: "keen_bad", fetch }),
      fallback: [backup],
    });
    const err = await errorOf(search.web.search({ query: "test" }));
    expect(err.code).toBe("auth");
    expect(err.status).toBe(status);
    expect(backup.calls).toHaveLength(0);
  }
});

test("maps 400, 404, and 409 to non-transient provider_error without fallback", async () => {
  for (const status of [400, 404, 409]) {
    const backup = createMockProvider({ id: "backup" });
    const fetch: FetchTransport = async () =>
      Response.json({ error: { code: "invalid_request", message: "bad request" } }, { status });

    const search = createSearch({
      provider: keenable({ apiKey: "keen_test", fetch }),
      fallback: [backup],
    });
    const err = await errorOf(search.web.search({ query: "test" }));
    expect(err.code).toBe("provider_error");
    expect(err.status).toBe(status);
    expect(backup.calls).toHaveLength(0);
  }
});

test("maps 429 rate limit with retry-after and routes to fallback when configured", async () => {
  const fetch: FetchTransport = async () =>
    Response.json(
      { error: { code: "rate_limit", message: "too many requests" } },
      { status: 429, headers: { "retry-after": "2" } },
    );

  const solo = createSearch({ provider: keenable({ apiKey: "keen_test", fetch }) });
  const err = await errorOf(solo.web.search({ query: "test" }));
  expect(err.code).toBe("rate_limit");
  expect(err.status).toBe(429);
  expect(err.retryAfterMs).toBe(2000);

  const backup = createMockProvider({ id: "backup" });
  const withFallback = createSearch({ provider: keenable({ apiKey: "keen_test", fetch }), fallback: [backup] });
  const response = await withFallback.web.search({ query: "test" });
  expect(response.provider).toBe("backup");
  expect(response.warnings).toContainEqual({ code: "fallback_used", provider: "backup" });
  expect(response.attempts[0]).toMatchObject({
    provider: "keenable",
    outcome: "error",
    code: "rate_limit",
    status: 429,
  });
});

test("maps 408 and 5xx errors to transient unavailable and falls back", async () => {
  for (const status of [408, 500, 503, 504]) {
    const fetch: FetchTransport = async () => new Response("upstream failure", { status });
    const backup = createMockProvider({ id: "backup" });
    const search = createSearch({ provider: keenable({ apiKey: "keen_test", fetch }), fallback: [backup] });

    const response = await search.web.search({ query: "test" });
    expect(response.provider).toBe("backup");
    expect(response.attempts[0]).toMatchObject({
      provider: "keenable",
      outcome: "error",
      code: "unavailable",
      status,
    });
  }
});

test("rejects malformed responses with invalid_response", async () => {
  const cases: Array<() => Response> = [
    () => new Response("not json", { status: 200, headers: { "content-type": "application/json" } }),
    () => Response.json({ id: "srh_bad", results: "not-an-array" }),
    () => Response.json({ id: "srh_bad", results: [{ url: "javascript:alert(1)", title: "bad" }] }),
    () => Response.json({ id: "srh_bad", results: [{ url: "https://example.com", snippet: 123 }] }),
    () => Response.json({ id: "bad id with spaces", results: [] }),
    () => Response.json({ id: "srh_bad", results: [], usage: { credits: -1 } }),
    () => Response.json({ id: "srh_bad", results: [], warning: 42 }),
    () => Response.json({ id: "srh_bad", results: [], warnings: "not-an-array" }),
  ];

  for (const makeResponse of cases) {
    const search = createSearch({
      provider: keenable({ apiKey: "keen_test", fetch: async () => makeResponse() }),
    });
    const err = await errorOf(search.web.search({ query: "test" }));
    expect(err.code).toBe("invalid_response");
  }
});

test("propagates timeouts and caller aborts", async () => {
  const hanging: FetchTransport = (request) =>
    new Promise((_resolve, reject) => {
      request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
    });

  const timed = createSearch({ provider: keenable({ apiKey: "keen_test", fetch: hanging }), timeoutMs: 30 });
  const timeoutErr = await errorOf(timed.web.search({ query: "slow" }));
  expect(timeoutErr.code).toBe("timeout");

  const controller = new AbortController();
  controller.abort();
  const abortErr = await errorOf(
    createSearch({ provider: keenable({ apiKey: "keen_test", fetch: hanging }) }).web.search(
      { query: "cancelled" },
      { signal: controller.signal },
    ),
  );
  expect(abortErr.code).toBe("aborted");
});
