// Sets the version of publishable workspace library packages (explicitly excluding packages/searxng and private apps).
//
//   bun run set-version 1.0.2                  # all 4 publishable packages
//   bun run set-version 0.2.0 searchkit        # only the named package directory/directories
import { readFileSync, writeFileSync } from "node:fs";
import { listPublishablePackages } from "./packages.ts";

const [version, ...targets] = process.argv.slice(2);
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("Usage: bun run set-version <semver> [package-dir ...]");
  process.exit(2);
}

const publishable = listPublishablePackages();
if (targets.length > 0) {
  const known = new Set(publishable.map((pkg) => pkg.dirName));
  const unknown = targets.filter((dir) => !known.has(dir));
  if (unknown.length > 0) {
    console.error(`Unknown or excluded package(s): ${unknown.join(", ")}`);
    console.error(`Publishable: ${publishable.map((pkg) => pkg.dirName).join(", ")}`);
    process.exit(1);
  }
}

const selected = targets.length > 0 ? publishable.filter((pkg) => targets.includes(pkg.dirName)) : publishable;
for (const pkg of selected) {
  const text = readFileSync(pkg.manifestPath, "utf8");
  const updated = text.replace(/"version": "[^"]*"/, `"version": "${version}"`);
  if (updated === text && pkg.manifest.version !== version) {
    throw new Error(`Could not update version field in ${pkg.manifestPath}`);
  }
  writeFileSync(pkg.manifestPath, updated);
  console.log(`${pkg.manifest.name} ${pkg.manifest.version} -> ${version}`);
}
