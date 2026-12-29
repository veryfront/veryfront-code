import { dirname, extname, isAbsolute, resolve } from "node:path";
import { createRequire } from "node:module";
import { parseExtensionManifest } from "#veryfront/extensions/manifest-reader.ts";
import { defineError } from "#veryfront/errors/types.ts";
import type { TypeScriptDecoratorOptions } from "./bundler.ts";

const MAX_TSCONFIG_EXTENDS_DEPTH = 16;
const TSCONFIG_DIAGNOSTIC_PATH = "tsconfig.json";

const TSCONFIG_DEPTH_ERROR = defineError({
  slug: "tsconfig-inheritance-too-deep",
  category: "CONFIG",
  status: 422,
  title: "TypeScript configuration inheritance is too deep",
  suggestion:
    `Keep tsconfig.json "extends" chains at or below ${MAX_TSCONFIG_EXTENDS_DEPTH} levels`,
});

const TSCONFIG_CYCLE_ERROR = defineError({
  slug: "tsconfig-inheritance-cycle",
  category: "CONFIG",
  status: 422,
  title: "TypeScript configuration inheritance contains a cycle",
  suggestion: 'Remove the tsconfig.json "extends" entry that points back at an ancestor',
});

const TSCONFIG_READ_ERROR = defineError({
  slug: "tsconfig-read-failed",
  category: "CONFIG",
  status: 422,
  title: "TypeScript configuration could not be read",
  suggestion: 'Check the tsconfig.json "extends" entry and filesystem permissions',
});

const TSCONFIG_EXTENDS_RESOLUTION_ERROR = defineError({
  slug: "tsconfig-extends-resolution-failed",
  category: "CONFIG",
  status: 422,
  title: "TypeScript configuration inheritance target could not be resolved",
  suggestion: 'Check the tsconfig.json "extends" package name and installation',
});

/**
 * Input for {@link readTypeScriptDecoratorOptions}.
 *
 * `configPath` is the root `tsconfig.json` to read. The two optional hooks let
 * a caller supply its own I/O: `readTextFile` replaces the default
 * `node:fs/promises` read, so a sandboxed or snapshot-backed caller can stay
 * inside its own boundary, and `resolveExtends` replaces the default Node
 * resolution of an `extends` specifier.
 */
export interface ReadTypeScriptDecoratorOptionsInput {
  /** Root TypeScript configuration to read. A missing file resolves to both flags off. */
  readonly configPath: string;
  /** Read one configuration file. Defaults to `node:fs/promises`. */
  readonly readTextFile?: (path: string) => Promise<string>;
  /** Resolve one `extends` specifier to a path. Defaults to Node resolution. */
  readonly resolveExtends?: (specifier: string, fromPath: string) => Promise<string>;
}

interface ParsedTypeScriptConfig {
  readonly extends?: unknown;
  readonly compilerOptions?: unknown;
}

type PartialDecoratorOptions = {
  experimentalDecorators?: boolean;
  emitDecoratorMetadata?: boolean;
};

function isMissingFileError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const descriptor = Reflect.getOwnPropertyDescriptor(error, "code");
  return descriptor?.value === "ENOENT" || descriptor?.value === "NotFound";
}

function diagnosticIncludesPath(value: unknown, path: string, seen = new Set<object>()): boolean {
  if (path.length === 0) return false;
  if (typeof value === "string") return value.includes(path);
  if (value === null || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);

  let descriptors: PropertyDescriptorMap;
  try {
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    return true;
  }

  for (const descriptor of Object.values(descriptors)) {
    if (!("value" in descriptor)) continue;
    if (diagnosticIncludesPath(descriptor.value, path, seen)) return true;
  }
  return false;
}

async function defaultReadTextFile(path: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return await readFile(path, "utf8");
}

function withJsonExtension(path: string): string {
  const extension = extname(path).toLowerCase();
  return extension === ".json" || extension === ".jsonc" ? path : `${path}.json`;
}

function defaultResolveExtends(
  specifier: string,
  fromPath: string,
): Promise<string> {
  if (isAbsolute(specifier) || specifier.startsWith(".")) {
    return Promise.resolve(withJsonExtension(resolve(dirname(fromPath), specifier)));
  }

  const require = createRequire(resolve(dirname(fromPath), "package.json"));
  try {
    return Promise.resolve(require.resolve(specifier));
  } catch (firstError) {
    try {
      return Promise.resolve(require.resolve(`${specifier}/tsconfig.json`));
    } catch {
      return Promise.reject(firstError);
    }
  }
}

function inheritedSpecifiers(value: unknown): string[] {
  if (typeof value === "string" && value.length > 0) return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

function ownBoolean(value: unknown, key: keyof TypeScriptDecoratorOptions): boolean | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
  return typeof descriptor?.value === "boolean" ? descriptor.value : undefined;
}

function localDecoratorOptions(config: ParsedTypeScriptConfig): PartialDecoratorOptions {
  const compilerOptions = config.compilerOptions;
  const options: PartialDecoratorOptions = {};
  const experimentalDecorators = ownBoolean(compilerOptions, "experimentalDecorators");
  const emitDecoratorMetadata = ownBoolean(compilerOptions, "emitDecoratorMetadata");
  if (experimentalDecorators !== undefined) {
    options.experimentalDecorators = experimentalDecorators;
  }
  if (emitDecoratorMetadata !== undefined) {
    options.emitDecoratorMetadata = emitDecoratorMetadata;
  }
  return options;
}

function localCompilerOptions(
  config: ParsedTypeScriptConfig,
  path: string,
): Record<string, unknown> {
  const local = config.compilerOptions !== null && typeof config.compilerOptions === "object"
    ? { ...config.compilerOptions } as Record<string, unknown>
    : {};
  // Preserve the decorator reader's boolean-only override semantics.
  delete local.experimentalDecorators;
  delete local.emitDecoratorMetadata;
  if (typeof local.baseUrl === "string") local.baseUrl = resolve(dirname(path), local.baseUrl);
  return { ...local, ...localDecoratorOptions(config) };
}

function mergeCompilerOptions(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
  pathsOrigins: WeakMap<Record<string, unknown>, string>,
  sourceDir?: string,
): Record<string, unknown> {
  const merged = { ...base, ...override };
  const origin = Object.hasOwn(override, "paths")
    ? sourceDir ?? pathsOrigins.get(override)
    : pathsOrigins.get(base);
  if (origin !== undefined) pathsOrigins.set(merged, origin);
  return merged;
}

/**
 * Resolve the two legacy-decorator flags from a TypeScript configuration.
 *
 * JSONC parsing reuses the framework manifest parser. Inheritance is bounded,
 * cycle checked, and merged in TypeScript precedence order: later parents win,
 * then the child config overrides them.
 */
export async function readTypeScriptDecoratorOptions(
  input: ReadTypeScriptDecoratorOptionsInput,
): Promise<TypeScriptDecoratorOptions> {
  const options = await readTypeScriptCompilerOptions(input);
  return Object.freeze({
    experimentalDecorators: options.experimentalDecorators === true,
    emitDecoratorMetadata: options.emitDecoratorMetadata === true,
  });
}

/** @internal Resolve compiler settings through the same bounded configuration boundary. */
export async function readTypeScriptCompilerOptions(
  input: ReadTypeScriptDecoratorOptionsInput,
): Promise<Readonly<Record<string, unknown>>> {
  const readTextFile = input.readTextFile ?? defaultReadTextFile;
  const callerOwnsReadBoundary = input.readTextFile !== undefined;
  const resolveExtends = input.resolveExtends ?? defaultResolveExtends;
  const callerOwnsResolveBoundary = input.resolveExtends !== undefined;
  const cache = new Map<string, Record<string, unknown>>();
  const active = new Set<string>();
  const pathsOrigins = new WeakMap<Record<string, unknown>, string>();

  const resolveParent = async (specifier: string, path: string): Promise<string> => {
    try {
      return await resolveExtends(specifier, path);
    } catch (error) {
      if (callerOwnsResolveBoundary && !diagnosticIncludesPath(error, path)) throw error;
      throw TSCONFIG_EXTENDS_RESOLUTION_ERROR.create({
        detail: "TypeScript configuration inheritance target could not be resolved",
        cause: new Error("TypeScript configuration inheritance resolution failed"),
      });
    }
  };

  const read = async (
    path: string,
    depth: number,
    root: boolean,
  ): Promise<Record<string, unknown>> => {
    const cached = cache.get(path);
    if (cached) return cached;
    if (depth > MAX_TSCONFIG_EXTENDS_DEPTH) {
      throw TSCONFIG_DEPTH_ERROR.create({
        detail: `TypeScript configuration inheritance exceeds ${MAX_TSCONFIG_EXTENDS_DEPTH} levels`,
      });
    }
    if (active.has(path)) {
      throw TSCONFIG_CYCLE_ERROR.create({
        detail: "TypeScript configuration inheritance contains a cycle",
      });
    }

    let source: string;
    try {
      source = await readTextFile(path);
    } catch (error) {
      if (root && isMissingFileError(error)) return {};
      if (callerOwnsReadBoundary && !diagnosticIncludesPath(error, path)) {
        throw error;
      }
      throw TSCONFIG_READ_ERROR.create({
        detail: root
          ? "TypeScript configuration could not be read"
          : "Inherited TypeScript configuration could not be read",
        cause: new Error("TypeScript configuration read failed"),
      });
    }

    active.add(path);
    try {
      const config = parseExtensionManifest<ParsedTypeScriptConfig>(
        source,
        "jsonc",
        TSCONFIG_DIAGNOSTIC_PATH,
      );
      let merged: Record<string, unknown> = {};
      for (const specifier of inheritedSpecifiers(config.extends)) {
        const parentPath = await resolveParent(specifier, path);
        const parent = await read(parentPath, depth + 1, false);
        merged = mergeCompilerOptions(merged, parent, pathsOrigins);
      }
      merged = mergeCompilerOptions(
        merged,
        localCompilerOptions(config, path),
        pathsOrigins,
        dirname(path),
      );
      cache.set(path, merged);
      return merged;
    } finally {
      active.delete(path);
    }
  };

  const options = await read(input.configPath, 0, true);
  const pathsBase = typeof options.baseUrl === "string"
    ? options.baseUrl
    : pathsOrigins.get(options);
  if (
    pathsBase && options.paths !== null && typeof options.paths === "object" &&
    !Array.isArray(options.paths)
  ) {
    options.paths = Object.fromEntries(
      Object.entries(options.paths).map(([pattern, targets]) => [
        pattern,
        Array.isArray(targets)
          ? targets.map((target) =>
            typeof target === "string" ? resolve(pathsBase, target) : target
          )
          : targets,
      ]),
    );
  }
  return Object.freeze(options);
}
