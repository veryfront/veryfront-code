/** Project files that can answer a browser module address, in lookup order. */

const SOURCE_EXTENSIONS = [
  ".json",
  // Embedded sources of compiled binaries.
  ".tsx.src",
  ".ts.src",
  ".jsx.src",
  ".js.src",
  ".mdx.src",
  ".md.src",
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  ".mjs", // Already-compiled ESM (e.g. Panda's generated styled-system/*.mjs)
  ".mdx",
  ".md",
];
const KNOWN_EXTENSION = /\.(json|tsx|ts|jsx|js|mjs|mdx|md)(\.src)?$/;
const STRIPPED_PREFIXES = ["components/", "pages/", "lib/", "app/", "src/"];
const COMMON_DIRECTORIES = ["components", "app", "pages", "lib", "src"];

export interface ModuleSourceCandidates {
  /** The address without a leading slash, module prefix or known extension. */
  stem: string;
  /** Known extension in `basePath`, including `.src`. */
  basePathExtension: string | null;
  /** Extension the request names, without the dot. */
  requestedExtension: string | null;
  /** The path exactly as requested, when it carries a known extension. */
  exactPath: string | null;
  /** Fallback paths for older addresses. A matching group must name only one file. */
  groups: string[][];
}

export function getSourceExtensions(): string[] {
  return [...SOURCE_EXTENSIONS];
}

/** List what `stem` can be found as. Each is a path without its extension. */
export function listModuleSourceStems(stem: string): string[] {
  return [
    stem,
    ...STRIPPED_PREFIXES
      .filter((prefix) => stem.startsWith(prefix))
      .map((prefix) => stem.slice(prefix.length)),
    `${stem}/index`,
    ...COMMON_DIRECTORIES.map((dir) => `${dir}/${stem}`),
  ];
}

/** Read the path without its extension, as `listModuleSourceCandidates` does. */
export function readModuleSourceStem(basePath: string): string {
  const stem = basePath.replace(KNOWN_EXTENSION, "").replace(/^\/+/, "");
  return stem.startsWith("_vf_modules/") ? stem.slice("_vf_modules/".length) : stem;
}

/** List source candidates. An explicit source ending must resolve exactly. */
export function listModuleSourceCandidates(
  basePath: string,
  requestedModulePath: string = basePath,
): ModuleSourceCandidates {
  const known = KNOWN_EXTENSION.exec(basePath);
  const requestedExtension = KNOWN_EXTENSION.exec(requestedModulePath)?.[1] ?? known?.[1] ?? null;
  const stem = readModuleSourceStem(basePath);

  const fallback = requestedExtension !== null && requestedExtension !== "json"
    ? SOURCE_EXTENSIONS.filter((ext) => ext !== ".json")
    : SOURCE_EXTENSIONS;
  const extensions = requestedExtension === "mjs" ? [".mjs"] : fallback;
  const withExtensions = (path: string) => extensions.map((ext) => path + ext);

  return {
    stem,
    basePathExtension: known?.[0] ?? null,
    requestedExtension,
    exactPath: known ? basePath : null,
    // A native .mjs address also supports MJS directory barrels. Generated
    // source-qualified references end in .js and remain exact-only.
    groups: known && !(requestedExtension === "mjs" && requestedModulePath === basePath)
      ? []
      : listModuleSourceStems(stem).map(withExtensions),
  };
}
