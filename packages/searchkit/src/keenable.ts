import { SearchError } from "./errors.ts";
import { adapterOptions, jsonRequest, mappedResult, results, usage } from "./http.ts";
import type { AdapterOptions, SearchProvider } from "./types.ts";
import { optionalString, requestId } from "./validation.ts";

/** Keenable Web Search API (`POST /v1/search`), keyed access via `X-API-Key`. */
export function keenable(options: AdapterOptions): SearchProvider {
  const { apiKey, fetch } = adapterOptions(options);
  return Object.freeze({
    id: "keenable",
    capabilities: Object.freeze({
      domainFilters: true,
      maxIncludeDomains: 1,
      maxExcludeDomains: 1000,
    }),
    async search(request, { signal }) {
      const body = await jsonRequest(fetch, "https://api.keenable.ai/v1/search", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
        body: JSON.stringify({
          query: request.query,
          max_results: request.limit,
          ...(request.includeDomains?.[0] ? { site: request.includeDomains[0] } : {}),
          ...(request.excludeDomains ? { exclude_domains: request.excludeDomains } : {}),
        }),
      });
      const id = requestId(body.id);
      const warning = optionalString(body.warning);
      if (body.warnings !== undefined && body.warnings !== null && !Array.isArray(body.warnings)) {
        throw new SearchError("invalid_response");
      }
      const retrievedAt = new Date().toISOString();
      return {
        results: results(body.results).map((row) =>
          mappedResult(row, "keenable", retrievedAt, { snippet: "snippet" }, id),
        ),
        usage: usage(body.usage, "credits", "credits"),
        warnings:
          warning || (Array.isArray(body.warnings) && body.warnings.length)
            ? [{ code: "provider_warning" as const, provider: "keenable" }]
            : [],
      };
    },
  } satisfies SearchProvider);
}
