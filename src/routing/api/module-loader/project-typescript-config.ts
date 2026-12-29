import * as pathHelper from "#veryfront/compat/path";
import { readTypeScriptCompilerOptions } from "#veryfront/extensions/bundler/typescript-config.ts";
import { captureBoundedTextReader } from "#veryfront/platform/adapters/bounded-text-reader.ts";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { isWithinDirectory } from "#veryfront/security/path-validation.ts";
import type { ProjectSourceSnapshot } from "./project-source-snapshot.ts";

const MAX_TYPESCRIPT_CONFIG_BYTES = 1024 * 1024;

export async function readProjectTypeScriptCompilerOptions(
  projectDir: string,
  sourceSnapshot: ProjectSourceSnapshot,
  allowHostConfigReads: boolean,
): Promise<Readonly<Record<string, unknown>>> {
  const projectRoot = pathHelper.resolve(projectDir);
  return await readTypeScriptCompilerOptions({
    configPath: pathHelper.join(projectRoot, "tsconfig.json"),
    readTextFile: async (path) => {
      const resolvedPath = pathHelper.resolve(path);
      if (isWithinDirectory(projectRoot, resolvedPath)) {
        return await sourceSnapshot.readTextFileWithinLimit(
          resolvedPath,
          MAX_TYPESCRIPT_CONFIG_BYTES,
          "TypeScript configuration",
        );
      }
      if (!allowHostConfigReads) {
        throw new TypeError(
          "TypeScript configuration inheritance outside the project directory requires trusted host execution",
        );
      }
      return await readTrustedHostTypeScriptConfig(resolvedPath);
    },
    ...(allowHostConfigReads ? {} : {
      resolveExtends: (specifier: string, fromPath: string) =>
        resolveIsolatedTypeScriptExtends(specifier, fromPath, projectRoot),
    }),
  });
}

function withTypeScriptConfigExtension(path: string): string {
  const extension = pathHelper.extname(path).toLowerCase();
  return extension === ".json" || extension === ".jsonc" ? path : `${path}.json`;
}

function rejectExternalTypeScriptConfig(): never {
  throw new TypeError(
    "TypeScript configuration inheritance outside the project directory requires trusted host execution",
  );
}

function resolveIsolatedTypeScriptExtends(
  specifier: string,
  fromPath: string,
  projectRoot: string,
): Promise<string> {
  let candidate: string;
  if (pathHelper.isAbsolute(specifier) || specifier.startsWith(".")) {
    candidate = withTypeScriptConfigExtension(
      pathHelper.resolve(pathHelper.dirname(fromPath), specifier),
    );
  } else {
    if (specifier.includes("\\") || specifier.includes(":")) {
      rejectExternalTypeScriptConfig();
    }
    const parts = specifier.split("/");
    const packagePartCount = specifier.startsWith("@") ? 2 : 1;
    if (
      parts.length < packagePartCount ||
      parts.some((part) => part.length === 0 || part === "." || part === "..")
    ) {
      rejectExternalTypeScriptConfig();
    }
    const packageRoot = pathHelper.join(
      projectRoot,
      "node_modules",
      ...parts.slice(0, packagePartCount),
    );
    const subpath = parts.slice(packagePartCount);
    candidate = subpath.length === 0
      ? pathHelper.join(packageRoot, "tsconfig.json")
      : withTypeScriptConfigExtension(pathHelper.join(packageRoot, ...subpath));
  }

  if (!isWithinDirectory(projectRoot, candidate)) {
    rejectExternalTypeScriptConfig();
  }
  return Promise.resolve(candidate);
}

async function readTrustedHostTypeScriptConfig(path: string): Promise<string> {
  const hostFileSystem = createFileSystem();
  if (!hostFileSystem.lstat) {
    throw new TypeError("Trusted TypeScript configuration requires lstat support");
  }
  const info = await hostFileSystem.lstat(path);
  if (!info.isFile || info.isSymlink) {
    throw new TypeError("Trusted TypeScript configuration must be a regular file");
  }
  const reader = captureBoundedTextReader(
    hostFileSystem,
    "Trusted TypeScript configuration reader",
  );
  return (await reader.readUtf8(
    path,
    MAX_TYPESCRIPT_CONFIG_BYTES,
    "TypeScript configuration",
  )).content;
}
