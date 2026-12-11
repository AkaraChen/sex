# @searxng-js/sex-parse

Convert uploaded files to Markdown by running the [`here-docs`](https://www.npmjs.com/package/here-docs) CLI as a subprocess from Node (>= 20.3) or Bun.

```sh
npm install @searxng-js/sex-parse
```

```ts
import { readFile } from "node:fs/promises";
import { Parser } from "@searxng-js/sex-parse";

const parser = new Parser();
const bytes = await readFile("report.docx");
const { markdown, warnings } = await parser.parse({ bytes, filename: "report.docx" });
```

Bytes are streamed on stdin (`- --filename <name> --json`), keeping native OCR engines isolated from your main process. Requires `here-docs` on `PATH` or `options.path` pointing to its executable or CLI script.

MIT licensed. Source: https://github.com/AkaraChen/sex/tree/main/packages/parse
