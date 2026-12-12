// Builds `dist/` (ESM .js + .d.ts via tsc -p tsconfig.build.json) for all buildable packages in dependency order.
//
//   bun run build:packages               # build all packages with tsconfig.build.json
//   bun run build:packages local parse   # build only the named package directories
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { exportTargets, listBuildablePackages, ROOT, runInherited } from "./packages.ts";

const requested = process.argv.slice(2);
const flags = requested.filter((arg) => arg.startsWith("-"));
if (flags.length > 0) {
  console.error(`Unknown option(s): ${flags.join(", ")}`);
  console.error("Usage: bun run build:packages [package-dir ...]");
  process.exit(2);
}

const buildable = listBuildablePackages();
if (requested.length > 0) {
  const known = new Set(buildable.map((pkg) => pkg.dirName));
  const unknown = requested.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    console.error(`Unknown buildable package(s): ${unknown.join(", ")}`);
    console.error(`Available: ${buildable.map((pkg) => pkg.dirName).join(", ")}`);
    process.exit(1);
  }
}

const selected = requested.length > 0 ? buildable.filter((pkg) => requested.includes(pkg.dirName)) : buildable;
const tscBin = join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
if (!existsSync(tscBin)) {
  console.error(`TypeScript compiler not found at ${tscBin}; run \`bun install\` first.`);
  process.exit(1);
}

const started = performance.now();
console.log(`Building ${selected.length} package(s): ${selected.map((pkg) => pkg.dirName).join(" ")}`);
for (const pkg of selected) {
  rmSync(join(pkg.dir, "dist"), { recursive: true, force: true });
  const code = runInherited(tscBin, ["-p", "tsconfig.build.json"], pkg.dir);
  if (code !== 0) process.exit(code);
  for (const target of exportTargets(pkg.manifest)) {
    const resolved = join(pkg.dir, target);
    if (!existsSync(resolved)) {
      console.error(`${pkg.manifest.name}: expected built file ${target} at ${resolved}, but it was not emitted`);
      process.exit(1);
    }
  }
}
console.log(`Built ${selected.length} package(s) in ${((performance.now() - started) / 1000).toFixed(2)}s`);
