import { SearchError } from "./errors.ts";
import { adapterOptions, jsonRequest, mappedResult, results } from "./http.ts";
import type { AdapterOptions, SearchProvider } from "./types.ts";
import { optionalString, record } from "./validation.ts";

/** Standalone DeepSeek Web Search API (text search only; image search stays native). */
export function deepseek(options: AdapterOptions): SearchProvider {
  const { apiKey, fetch } = adapterOptions(options);
  return Object.freeze({
    id: "deepseek",
    capabilities: Object.freeze({
      domainFilters: false,
      maxIncludeDomains: 0,
      maxExcludeDomains: 0,
      maxQueryLength: 10_000,
    }),
    async search(request, { signal }) {
      const body = await jsonRequest(fetch, "https://api.deepseek.com/v1/tools/search", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          type: "text",
          query: request.query,
          count: request.limit,
          need_content: false,
        }),
      });
      if (body.type !== "text") throw new SearchError("invalid_response");
      const retrievedAt = new Date().toISOString();
      return {
        results: results(body.results).map((value) => {
          const row = record(value);
          const summary = optionalString(row.summary);
          const mapped = mappedResult(row, "deepseek", retrievedAt, { snippet: "snippet", score: "rerank_score" });
          return !mapped.snippet && summary ? { ...mapped, snippet: summary } : mapped;
        }),
        usage: null,
        warnings: [],
      };
    },
  } satisfies SearchProvider);
}
