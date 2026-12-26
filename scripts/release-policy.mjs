/**
 * Which versions this repository may release.
 *
 * Any 0.x version may be released. A version of 1.0 or higher, prereleases
 * included, needs Koji's (@kwakayama) approval of that exact release. The
 * release script, `deno task lint:release-policy` and the release workflow all
 * refuse it until the version is listed in APPROVED_VERSIONS.
 *
 * Plain JavaScript, because the release workflow runs it with Node alone.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Exact versions of 1.0 or higher that Koji approved, for example "1.0.0".
 * Add one only in the pull request that prepares that release, and link the
 * approval there. An approved "1.0.0-rc" covers the "1.0.0-rc.<number>" builds
 * that the release workflow makes from it.
 *
 * @type {readonly string[]}
 */
export const APPROVED_VERSIONS = [];

const ZERO_VERSION = /^0\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * @param {unknown} version
 * @param {readonly string[]} approved
 * @returns {boolean}
 */
export function isReleaseAllowed(version, approved = APPROVED_VERSIONS) {
  if (typeof version !== "string") return false;
  if (ZERO_VERSION.test(version) || approved.includes(version)) return true;
  const build = version.match(/^(.+-.+)\.[1-9]\d*$/);
  return build !== null && approved.includes(build[1]);
}

/**
 * @param {unknown} version
 * @param {string} source Where the version comes from, for the error message.
 * @param {readonly string[]} approved
 */
export function assertReleaseAllowed(version, source, approved = APPROVED_VERSIONS) {
  if (isReleaseAllowed(version, approved)) return;
  throw new Error(
    `${source}: version ${JSON.stringify(version)} may not be released. ` +
      "Only 0.x versions may be released without approval. A version of 1.0 or higher, " +
      "prereleases included, needs Koji's (@kwakayama) approval of that exact release. " +
      "After the approval, add the version to APPROVED_VERSIONS in scripts/release-policy.mjs " +
      "in the release pull request.",
  );
}

/**
 * Every version in the source tree that can reach a published package.
 *
 * @param {(path: string) => string} read
 * @returns {{ source: string, version: unknown }[]}
 */
export function collectReleaseVersions(read) {
  const root = JSON.parse(read("deno.json"));
  const versions = [{ source: "deno.json", version: root.version }];
  for (const member of root.workspace ?? []) {
    const path = `${member.replace(/^\.\//, "").replace(/\/$/, "")}/deno.json`;
    const manifest = JSON.parse(read(path));
    if (manifest.version !== undefined) versions.push({ source: path, version: manifest.version });
    for (const runtimePackage of manifest.veryfront?.npm?.runtimePackages ?? []) {
      if (runtimePackage.version !== undefined) {
        versions.push({ source: `${path} (${runtimePackage.name})`, version: runtimePackage.version });
      }
    }
  }
  const constantPath = "src/utils/version-constant.ts";
  const constant = read(constantPath).match(/^export const VERSION = "([^"]*)";$/m);
  versions.push({ source: constantPath, version: constant?.[1] });
  return versions;
}

/** @param {(path: string) => string} read */
export function checkReleaseVersions(read) {
  const versions = collectReleaseVersions(read);
  for (const { source, version } of versions) assertReleaseAllowed(version, source);
  return versions.length;
}

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = new URL("../", import.meta.url);
  try {
    const count = checkReleaseVersions((path) => readFileSync(new URL(path, root), "utf8"));
    console.log(`Release policy: ${count} versions may be released.`);
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
