/** Bundle paths use forward slashes regardless of the host operating system. */
export interface OkfPathOptions {
  bundleRoot?: string;
  bundleVersion?: string | number;
  /** Paths in the same namespace as the document, for legacy root fallback. */
  availablePaths?: ReadonlySet<string>;
}

function resolveWithin(root: string, directory: string[], path: string): string | null {
  const segments = [...directory];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!segments.length) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  if (!segments.length) return null;
  return (root ? root + "/" : "") + segments.join("/");
}

/** Resolve OKF §6 path fields without opening a file or following external references. */
export function okfPathResolver(file: string, options: OkfPathOptions) {
  const { bundleRoot: root = "", bundleVersion, availablePaths } = options;
  const legacy = bundleVersion == null || String(bundleVersion).trim() === "" ||
    /^0\.[012]$/.test(String(bundleVersion).trim());
  const relative = root ? file.slice(root.length + 1) : file;
  const directory = relative.split("/").slice(0, -1);
  return (value: string): string | null => {
    if (root && !file.startsWith(root + "/")) return null;
    const raw = value.trim().split(/[?#]/, 1)[0];
    if (!raw || (!legacy && /\s/.test(raw))) return null;
    const literalLocal = resolveWithin(root, raw.startsWith("/") ? [] : directory, raw);
    const literalRoot = resolveWithin(root, [], raw);
    const hasLiteralTarget = legacy && availablePaths &&
      ((literalLocal !== null && availablePaths.has(literalLocal)) ||
        (!raw.startsWith("/") && literalRoot !== null && availablePaths.has(literalRoot)));
    let path: string;
    try {
      path = hasLiteralTarget ? raw : decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (
      /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path) || path.includes("\\") ||
      [...path].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
    ) return null;
    if (path.startsWith("/")) return resolveWithin(root, [], path);
    const local = resolveWithin(root, directory, path);
    if (!local || !legacy || !availablePaths || availablePaths.has(local)) return local;
    const fallback = resolveWithin(root, [], path);
    return fallback && availablePaths.has(fallback) ? fallback : local;
  };
}

/** A replacement names another concept. It cannot turn untyped Markdown into an asset. */
export function okfCompanionPaths(
  metadata: Record<string, unknown>,
  resolve: (value: string) => string | null,
): string[] {
  const paths = new Set<string>();
  function add(value: unknown) {
    if (typeof value === "string") {
      const path = resolve(value);
      if (path) paths.add(path);
    } else if (Array.isArray(value)) {
      for (const entry of value) add(entry);
    } else if (value && typeof value === "object") {
      const entry = value as Record<string, unknown>;
      add(entry.resource);
      add(entry.path);
    }
  }
  for (const key of ["resource", "sources", "computation", "attester", "executor"]) {
    add(metadata[key]);
  }
  return [...paths];
}
