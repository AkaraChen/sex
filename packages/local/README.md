# @searxng-js/sex-local

Run [`firecrawl-local`](https://crates.io/crates/firecrawl-local) as a managed child process and call its HTTP API from Node (>= 20.3) or Bun.

```sh
npm install @searxng-js/sex-local
```

```ts
import { LocalService } from "@searxng-js/sex-local";

const local = new LocalService();
const client = await local.client();
const res = await client.scrape({ url: "https://example.com", formats: ["markdown"] });
await local.close();
```

- `@searxng-js/sex-local` — `LocalService` (lazy start, restart after exit, 3 failures/60 s cooldown, forced `FIRECRAWL_CLOUD=off`) plus all host and client exports.
- `@searxng-js/sex-local/host` — `startServer()`, `resolveBinary()`, `registerEmbedded()`, `StartServerError`.
- `@searxng-js/sex-local/client` — `createClient()`, `LocalError`, `CallTime` (`signal` + `deadlineAt`).

Requires `firecrawl-local` on `PATH` (or `binaryPath`, or an external `url`).

MIT licensed. Source: https://github.com/AkaraChen/sex/tree/main/packages/local
