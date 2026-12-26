import { basename, dirname, fromFileUrl, isAbsolute, join } from "#veryfront/compat/path";
import { readExtensionManifest } from "./manifest-reader.ts";
import { firstPartyVersions } from "../../scripts/build/first-party-versions.ts";
import { VERSION } from "#veryfront/utils/version-constant.ts";
import { quoteDiagnosticString } from "./diagnostic-string.ts";
import { EXTENSION_VALIDATION_ERROR } from "./errors.ts";
import { formatInstallCommand } from "./install-command.ts";

/** Compare published package versions, never a factory's own extension metadata. */
export function assertCompatibleExtensionVersion(
  packageName: string,
  version: unknown,
  frameworkVersion: string = VERSION,
): void {
  if (!/^@veryfront\/ext-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(packageName)) return;
  if (typeof version !== "string" || version === frameworkVersion) return;
  const expected = firstPartyVersions(frameworkVersion).peer;
  if (
    /^\d/.test(version) &&
    firstPartyVersions(version).peer === expected
  ) return;

  const command = formatInstallCommand(`${packageName}@${frameworkVersion}`);
  throw EXTENSION_VALIDATION_ERROR.create({
    detail: `veryfront@${frameworkVersion} requires ${packageName}@${expected}. Found ${
      quoteDiagnosticString(`${packageName}@${version}`)
    }. Run ${command}`,
  });
}

/**
 * Export maps normally hide package.json. Start at the selected entry and
 * stop at the package boundary, including in symlinked installations.
 */
export async function checkResolvedExtensionVersion(
  packageName: string,
  resolved: string,
): Promise<void> {
  const path = resolved.startsWith("file:") ? fromFileUrl(resolved) : resolved;
  if (!isAbsolute(path)) return;
  let dir = dirname(path);
  while (dir !== dirname(dir) && basename(dir) !== "node_modules") {
    const result = await readExtensionManifest<{ name?: string; version?: unknown }>(
      join(dir, "package.json"),
      { syntax: "json" },
    );
    if (result.kind === "found" && result.manifest?.name) {
      if (result.manifest.name === packageName) {
        assertCompatibleExtensionVersion(packageName, result.manifest.version);
      }
      return;
    }
    dir = dirname(dir);
  }
}
