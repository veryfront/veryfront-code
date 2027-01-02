import * as pathHelper from "#veryfront/compat/path";
import { createError, toError } from "#veryfront/errors";
import { isWithinDirectory } from "#veryfront/security/path-validation.ts";

const EXT_TO_LOADER: Record<string, "tsx" | "jsx" | "ts" | "js" | "json"> = {
  tsx: "tsx",
  jsx: "jsx",
  ts: "ts",
  json: "json",
};

export const FILE_EXTENSIONS: string[] = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs"];

/** vfile uses only cwd from its process helper. Bundle that operation without exporting the process object. */
export function projectDependencySource(filePath: string, source: string): string {
  if (!/(?:^|[\\/])node_modules[\\/]vfile[\\/]lib[\\/]minproc\.(?:js|d\.ts)$/.test(filePath)) {
    return source;
  }
  const helper = source.trim();
  if (
    helper !== "export {default as minproc} from 'node:process'" &&
    helper !== 'export { default as minproc } from "node:process";\n' +
        "//# sourceMappingURL=minproc.d.ts.map"
  ) return source;

  return 'import { cwd } from "node:process";\nexport const minproc = { cwd };\n';
}

/**
 * Validates that a module path is contained within the project directory.
 * Prevents path traversal attacks that could load arbitrary files from the host.
 */
export function validateModulePath(modulePath: string, projectDir: string): void {
  const resolved = pathHelper.resolve(modulePath);
  const resolvedProject = pathHelper.resolve(projectDir);

  if (!isWithinDirectory(resolvedProject, resolved)) {
    throw toError(
      createError({
        type: "api",
        // The file name only: an outside path would expose the host's layout.
        message: `[API] module path escapes project directory: ${pathHelper.basename(modulePath)}`,
      }),
    );
  }
}

export function getLoaderForFile(filePath: string): "tsx" | "jsx" | "ts" | "js" | "json" {
  const ext = filePath.split(".").pop() ?? "";
  return EXT_TO_LOADER[ext] ?? "js";
}
