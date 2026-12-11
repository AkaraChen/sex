# @searxng-js/sex-search

Search the web through [`@searxng-js/searxng`](https://www.npmjs.com/package/@searxng-js/searxng) and [`@searxng-js/searchkit`](https://www.npmjs.com/package/@searxng-js/searchkit) providers in the Firecrawl v2 search shape, for Node (>= 20.3) and Bun.

```sh
npm install @searxng-js/sex-search
```

```ts
import { Searxng, SearxngBackend, SearchChain } from "@searxng-js/sex-search";

const searxng = new Searxng();
const chain = new SearchChain([new SearxngBackend(searxng)]);
const { data, warnings, provider } = await chain.search({ query: "firecrawl", limit: 5 });
await searxng.close();
```

- `Searxng` & `searchWeb()` — managed or external SearXNG supporting `web`, `news`, `images`, `categories`, `tbs`, `includeDomains`, `excludeDomains`.
- `ProviderBackend` & `PROVIDERS` — wraps any `@searxng-js/searchkit` adapter, refusing unsupported fields with explicit `warnings`.
- `SearchChain` & `withSearxngFallback()` — tries backends in order, falling back only on transient failures.

MIT licensed. Source: https://github.com/AkaraChen/sex/tree/main/packages/search
