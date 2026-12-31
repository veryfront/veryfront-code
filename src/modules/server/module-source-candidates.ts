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
const COMMON_DIRECTORIES = ["components", "app", "pages", "lib"];

export interface ModuleSourceCandidates {
  /** The address without a leading slash, module prefix or known extension. */
  stem: string;
  /** Known extension in `basePath`, including `.src`. */
  basePathExtension: string | null;
  /** Extension the request names, without the dot. */
  requestedExtension: string | null;
  /** The path exactly as requested, when it carries a known extension. */
  exactPath: string | null;
  /**
   * Fallback paths, tried after `exactPath`. The first existing file of the
   * first matching group wins, in the order the server render resolves an
   * import. The file found then passes the same browser checks as any other.
   */
  groups: string[][];
}

export function getSourceExtensions(): string[] {
  return [...SOURCE_EXTENSIONS];
}

/**
 * List what `stem` can be found as. Each is a path without its extension.
 * The named path comes first, also under `src/`, before files elsewhere.
 * Hosted releases keep their own order, so that a release finds the files it was built with.
 */
export function listModuleSourceStems(stem: string, hostedRelease = false): string[] {
  const elsewhere = STRIPPED_PREFIXES
    .filter((prefix) => stem.startsWith(prefix))
    .map((prefix) => stem.slice(prefix.length));
  const common = COMMON_DIRECTORIES.map((dir) => `${dir}/${stem}`);
  return hostedRelease
    ? [stem, ...elsewhere, `${stem}/index`, ...common, `src/${stem}`]
    : [stem, `${stem}/index`, `src/${stem}`, `src/${stem}/index`, ...elsewhere, ...common];
}

/** Read the path without its extension, as `listModuleSourceCandidates` does. */
export function readModuleSourceStem(basePath: string): string {
  const stem = basePath.replace(KNOWN_EXTENSION, "").replace(/^\/+/, "");
  return stem.startsWith("_vf_modules/") ? stem.slice("_vf_modules/".length) : stem;
}

/**
 * List source candidates. A file with the exact name always wins. Otherwise an
 * import as the author wrote it (`./X`, `./X.jsx` for `X.tsx`, or `@/X.tsx`
 * for `src/X.tsx`) falls back to the next file in lookup order.
 */
export function listModuleSourceCandidates(
  basePath: string,
  requestedModulePath: string = basePath,
  hostedRelease = false,
  exactSource = false,
): ModuleSourceCandidates {
  const known = KNOWN_EXTENSION.exec(basePath);
  const requestedExtension = KNOWN_EXTENSION.exec(requestedModulePath)?.[1] ?? known?.[1] ?? null;
  const stem = readModuleSourceStem(basePath);

  const fallback = requestedExtension !== null && requestedExtension !== "json"
    ? SOURCE_EXTENSIONS.filter((ext) => ext !== ".json")
    : SOURCE_EXTENSIONS;
  // A native .mjs import names only .mjs files, qualified or not.
  const extensions = requestedExtension === "mjs" || known?.[1] === "mjs" ? [".mjs"] : fallback;
  const withExtensions = (path: string) => extensions.map((ext) => path + ext);

  return {
    stem,
    basePathExtension: known?.[0] ?? null,
    requestedExtension,
    exactPath: known ? basePath : null,
    // JSON is data, so a JSON address never falls back to a script.
    groups: exactSource || known?.[1] === "json"
      ? []
      : listModuleSourceStems(stem, hostedRelease).map((path) =>
        // The exact name also comes first under `src/`.
        known && !hostedRelease && path === `src/${stem}`
          ? [...new Set([`${path}.${known[1]}`, ...withExtensions(path)])]
          : withExtensions(path)
      ),
  };
}
