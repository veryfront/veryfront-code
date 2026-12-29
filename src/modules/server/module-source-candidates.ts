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

/** List the project-relative files that `basePath` may resolve to.
 * A source ending left after removing the transport suffix names one file.
 * It must never fall back to another source or a shortened directory.
 */
export function listModuleSourceCandidates(
  basePath: string,
  requestedModulePath: string = basePath,
): ModuleSourceCandidates {
  const known = KNOWN_EXTENSION.exec(basePath);
  const requestedExtension = KNOWN_EXTENSION.exec(requestedModulePath)?.[1] ?? known?.[1] ?? null;
  let stem = (known ? basePath.replace(KNOWN_EXTENSION, "") : basePath).replace(/^\/+/, "");
  if (stem.startsWith("_vf_modules/")) stem = stem.slice("_vf_modules/".length);

  const fallback = requestedExtension !== null && requestedExtension !== "json"
    ? SOURCE_EXTENSIONS.filter((ext) => ext !== ".json")
    : SOURCE_EXTENSIONS;
  const extensions = requestedExtension === "mjs"
    ? [".mjs", ...fallback.filter((ext) => ext !== ".mjs")]
    : fallback;
  const withExtensions = (path: string) => extensions.map((ext) => path + ext);

  return {
    stem,
    basePathExtension: known?.[0] ?? null,
    requestedExtension,
    exactPath: known ? basePath : null,
    groups: known ? [] : [
      withExtensions(stem),
      ...STRIPPED_PREFIXES
        .filter((prefix) => stem.startsWith(prefix))
        .map((prefix) => withExtensions(stem.slice(prefix.length))),
      withExtensions(`${stem}/index`),
      ...COMMON_DIRECTORIES.map((dir) => withExtensions(`${dir}/${stem}`)),
    ],
  };
}
