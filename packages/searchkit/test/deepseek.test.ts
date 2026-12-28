import { expect, test } from "bun:test";
import { createSearch, deepseek, type FetchTransport, SearchError } from "../src/index.ts";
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

test("maps request parameters, auth header, and text search results", async () => {
  const seen: {
    url?: string;
    method?: string;
    auth?: string | null;
    contentType?: string | null;
    body?: unknown;
  } = {};

  const fetch: FetchTransport = async (request) => {
    seen.url = request.url;
    seen.method = request.method;
    seen.auth = request.headers.get("authorization");
    seen.contentType = request.headers.get("content-type");
    seen.body = await request.json();
    return Response.json({
      type: "text",
      results: [
        {
          rerank_score: 2.4,
          title: "DeepSeek V4 model released",
          url: "https://example.com/deepseek-v4",
          snippet: "DeepSeek V4 is now available, with tool calling and long-context support.",
          summary: "Longer model summary that should not override a non-empty snippet.",
          content: "",
          site_name: "Example News",
          site_icon: "https://example.com/favicon.ico",
          date: "2026-06-01T08:00:00+08:00",
          authority: 3,
        },
        {
          rerank_score: 1.6,
          title: "Summary fallback result",
          url: "https://example.com/fallback-summary",
          snippet: "",
          summary: "Used when snippet is empty.",
          content: "",
          site_name: null,
          site_icon: null,
          date: null,
          authority: -1,
        },
      ],
    });
  };

  const search = createSearch({ provider: deepseek({ apiKey: "sk-deepseek-test", fetch }) });
  const response = await search.web.search({ query: "DeepSeek V4 release", limit: 3 });

  expect(seen.url).toBe("https://api.deepseek.com/v1/tools/search");
  expect(seen.method).toBe("POST");
  expect(seen.auth).toBe("Bearer sk-deepseek-test");
  expect(seen.contentType).toBe("application/json");
  expect(seen.body).toEqual({
    type: "text",
    query: "DeepSeek V4 release",
    count: 3,
    need_content: false,
  });

  expect(response.provider).toBe("deepseek");
  expect(response.usage).toBeNull();
  expect(response.warnings).toEqual([]);
  expect(response.attempts).toHaveLength(1);
  expect(response.attempts[0]?.outcome).toBe("success");
  expect(response.results).toHaveLength(2);
  expect(response.results[0]).toMatchObject({
    url: "https://example.com/deepseek-v4",
    title: "DeepSeek V4 model released",
    snippet: "DeepSeek V4 is now available, with tool calling and long-context support.",
    score: 2.4,
    provenance: {
      provider: "deepseek",
      sourceUrl: "https://example.com/deepseek-v4",
    },
  });
  expect(response.results[1]).toMatchObject({
    url: "https://example.com/fallback-summary",
    title: "Summary fallback result",
    snippet: "Used when snippet is empty.",
    score: 1.6,
  });
});

test("uses default limit 5 and caps excess results to requested limit", async () => {
  let seenBody: Record<string, unknown> | undefined;
  const fetch: FetchTransport = async (request) => {
    seenBody = (await request.json()) as Record<string, unknown>;
    return Response.json({
      type: "text",
      results: Array.from({ length: 6 }, (_, i) => ({
        rerank_score: 2 - i * 0.1,
        title: `Hit ${i + 1}`,
        url: `https://example.com/${i + 1}`,
        snippet: `Snippet ${i + 1}`,
        summary: `Summary ${i + 1}`,
        content: "",
      })),
    });
  };

  const search = createSearch({ provider: deepseek({ apiKey: "sk-test", fetch }) });
  const response = await search.web.search({ query: "default limit" });
  expect(seenBody?.count).toBe(5);
  expect(response.results).toHaveLength(5);
});

test("empty results succeed without invoking fallback", async () => {
  const backup = createMockProvider({ id: "backup" });
  const fetch: FetchTransport = async () => Response.json({ type: "text", results: [] });

  const search = createSearch({
    provider: deepseek({ apiKey: "sk-test", fetch }),
    fallback: [backup],
  });
  const response = await search.web.search({ query: "no matches" });

  expect(response.provider).toBe("deepseek");
  expect(response.results).toEqual([]);
  expect(response.warnings).toEqual([]);
  expect(backup.calls).toHaveLength(0);
});

test("validates adapter configuration and declared capabilities before dispatch", async () => {
  expect(() => deepseek({ apiKey: "" })).toThrow(SearchError);
  expect(() => deepseek({ apiKey: "has space" })).toThrow(SearchError);
  expect(() => deepseek({ apiKey: "sk-test", extra: true } as never)).toThrow(SearchError);

  let called = 0;
  const fetch: FetchTransport = async () => {
    called += 1;
    return Response.json({ type: "text", results: [] });
  };
  const search = createSearch({ provider: deepseek({ apiKey: "sk-test", fetch }) });

  const domainErr = await errorOf(search.web.search({ query: "hello", includeDomains: ["example.com"] }));
  expect(domainErr.code).toBe("unsupported_option");

  const excludeErr = await errorOf(search.web.search({ query: "hello", excludeDomains: ["example.com"] }));
  expect(excludeErr.code).toBe("unsupported_option");

  const longQueryErr = await errorOf(search.web.search({ query: "a".repeat(10_001) }));
  expect(longQueryErr.code).toBe("unsupported_option");

  expect(called).toBe(0);
});

test("maps 401 and 402 to non-transient auth errors without fallback", async () => {
  for (const status of [401, 402]) {
    const backup = createMockProvider({ id: "backup" });
    const fetch: FetchTransport = async () =>
      Response.json(
        { error: { message: "Auth error", type: "auth_error", param: null, code: "auth_error" } },
        { status },
      );

    const search = createSearch({
      provider: deepseek({ apiKey: "sk-bad", fetch }),
      fallback: [backup],
    });
    const err = await errorOf(search.web.search({ query: "test" }));
    expect(err.code).toBe("auth");
    expect(err.status).toBe(status);
    expect(backup.calls).toHaveLength(0);
  }
});

test("maps 400 and 413 to non-transient provider_error without fallback", async () => {
  for (const status of [400, 413]) {
    const backup = createMockProvider({ id: "backup" });
    const fetch: FetchTransport = async () =>
      Response.json(
        {
          error: {
            message: status === 400 ? "Content Exists Risk" : "Request body too large",
            type: "invalid_request_error",
            param: null,
            code: "invalid_request_error",
          },
        },
        { status },
      );

    const search = createSearch({
      provider: deepseek({ apiKey: "sk-test", fetch }),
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
      { error: { message: "Rate limit exceeded", type: "rate_limit_error", param: null, code: "rate_limit" } },
      { status: 429, headers: { "retry-after": "2" } },
    );

  const solo = createSearch({ provider: deepseek({ apiKey: "sk-test", fetch }) });
  const err = await errorOf(solo.web.search({ query: "test" }));
  expect(err.code).toBe("rate_limit");
  expect(err.status).toBe(429);
  expect(err.retryAfterMs).toBe(2000);

  const backup = createMockProvider({ id: "backup" });
  const withFallback = createSearch({ provider: deepseek({ apiKey: "sk-test", fetch }), fallback: [backup] });
  const response = await withFallback.web.search({ query: "test" });
  expect(response.provider).toBe("backup");
  expect(response.warnings).toContainEqual({ code: "fallback_used", provider: "backup" });
  expect(response.attempts[0]).toMatchObject({
    provider: "deepseek",
    outcome: "error",
    code: "rate_limit",
    status: 429,
  });
});

test("maps 408 and 5xx errors to transient unavailable and falls back", async () => {
  for (const status of [408, 500, 503, 504]) {
    const fetch: FetchTransport = async () => new Response("upstream failure", { status });
    const backup = createMockProvider({ id: "backup" });
    const search = createSearch({ provider: deepseek({ apiKey: "sk-test", fetch }), fallback: [backup] });

    const response = await search.web.search({ query: "test" });
    expect(response.provider).toBe("backup");
    expect(response.attempts[0]).toMatchObject({
      provider: "deepseek",
      outcome: "error",
      code: "unavailable",
      status,
    });
  }
});

test("rejects malformed or non-text responses with invalid_response", async () => {
  const cases: Array<() => Response> = [
    () => new Response("not json", { status: 200, headers: { "content-type": "application/json" } }),
    () => Response.json({ type: "text_to_image", results: [] }),
    () => Response.json({ results: [] }),
    () => Response.json({ type: "text", results: "not-an-array" }),
    () => Response.json({ type: "text", results: [{ url: "javascript:alert(1)", title: "bad" }] }),
    () => Response.json({ type: "text", results: [{ url: "https://example.com", summary: 123 }] }),
  ];

  for (const makeResponse of cases) {
    const search = createSearch({
      provider: deepseek({ apiKey: "sk-test", fetch: async () => makeResponse() }),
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

  const timed = createSearch({ provider: deepseek({ apiKey: "sk-test", fetch: hanging }), timeoutMs: 30 });
  const timeoutErr = await errorOf(timed.web.search({ query: "slow" }));
  expect(timeoutErr.code).toBe("timeout");

  const controller = new AbortController();
  controller.abort();
  const abortErr = await errorOf(
    createSearch({ provider: deepseek({ apiKey: "sk-test", fetch: hanging }) }).web.search(
      { query: "cancelled" },
      { signal: controller.signal },
    ),
  );
  expect(abortErr.code).toBe("aborted");
});
