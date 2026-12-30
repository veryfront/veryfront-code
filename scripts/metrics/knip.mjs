// Knip reads package.json and tsconfig.json, but Deno owns the published
// entry points (including npm via dnt) and the framework's import aliases.
import { createRequire } from "node:module";
import { join } from "node:path/posix";

const load = createRequire(import.meta.url);
const config = load("../../knip.json");
const root = load("../../deno.json");
const entry = new Set(config.entry);
const paths = {};

for (const dir of [".", ...root.workspace]) {
  const manifest = load(`../../${dir}/deno.json`);
  const targets = manifest.exports;
  for (
    const target of typeof targets === "string"
      ? [targets]
      : Object.values(targets ?? {})
  ) {
    entry.add(join(dir, target));
  }

  for (const [name, target] of Object.entries(manifest.imports ?? {})) {
    if (!target.startsWith("./") && !target.startsWith("../")) continue;
    const wildcard = name.endsWith("/") ? "*" : "";
    const path = join(dir, target);
    const aliases = paths[name + wildcard] ??= [];
    const alias = "./" + path + wildcard;
    if (!aliases.includes(alias)) aliases.push(alias);

    // Hosted projects can resolve these by name even without an in-tree import.
    if (!wildcard && (name === "veryfront" || name.startsWith("veryfront/"))) {
      entry.add(path);
    }
  }
}

export default { ...config, entry: [...entry], paths };
