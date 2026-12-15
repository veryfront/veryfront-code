/**
 * Generate a CycloneDX 1.5 SBOM from a Deno lockfile.
 *
 * Usage: deno run --allow-read --allow-write scripts/build/generate-sbom.ts [--lock path] [--output path]
 *        deno run --allow-read --allow-write scripts/build/generate-sbom.ts \
 *          --all-manifests --output-dir dist/sbom
 *        deno run --allow-read --allow-write scripts/build/generate-sbom.ts \
 *          --manifest extensions/ext-sandbox-shell-tools/deno.json \
 *          --output dist/sbom-ext-sandbox-shell-tools.json
 *
 * Walks the selected lockfile so the SBOM lists the transitive npm graph that
 * ships in the binary, not just the top-level import map. Lock-only mode includes
 * only the selected lock graph; --manifest and --all-manifests additionally verify
 * and inventory source distributions in the selected workspace boundaries.
 *
 * --source-date-epoch <seconds> stamps the SBOM with that time instead of now.
 * Release jobs pass the commit time, so a rerun reproduces the published bytes.
 */

import { parseArgs } from "#std/flags";
import {
  parseLock,
  parseNameVersion,
  purl,
  SUPPORTED_LOCK_VERSIONS,
} from "../lib/deno-lock.ts";
import {
  type ManifestGenerationOptions,
  manifestsFromLock,
} from "../security/submit-dependency-snapshot.ts";

import { vendorComponentsByWorkspaceManifest } from "./vendor-source-components.ts";

export { SUPPORTED_LOCK_VERSIONS };

export interface CycloneDXComponent {
  type: "library";
  name: string;
  version: string;
  purl: string;
  hashes?: Array<{ alg: string; content: string }>;
  licenses?: Array<{ license: { id: string } }>;
  pedigree?: { ancestors: CycloneDXComponent[] };
  externalReferences?: Array<{ type: string; url: string }>;
  properties?: Array<{ name: string; value: string }>;
}

export interface SbomOutput {
  path: string;
  componentName: string;
  components: CycloneDXComponent[];
}

export interface DependencyIndexManifest {
  sourceLocation: string;
  group: "core" | "cli" | "react" | "extension" | "workspace";
  componentCount: number;
  components: Array<{
    name: string;
    version: string;
    purl: string;
  }>;
}

export interface DependencyIndex {
  generatedBy: string;
  manifests: DependencyIndexManifest[];
}

export interface DependencyBoundaryInputs {
  manifestImportsByPath?: Record<string, Record<string, string>>;
  vendorComponentsByManifest?: Record<string, CycloneDXComponent[]>;
}

export const SENSITIVE_DEPENDENCY_BOUNDARIES = [
  {
    label: "sandbox execution",
    sourceLocation: "extensions/ext-sandbox-shell-tools/deno.json",
    expectedComponents: ["ai", "zod"],
  },
  {
    label: "native SQLite storage",
    sourceLocation: "extensions/ext-db-sqlite/deno.json",
    expectedComponents: ["@types/better-sqlite3", "better-sqlite3"],
  },
  {
    label: "document extraction",
    sourceLocation: "extensions/ext-document-kreuzberg/deno.json",
    expectedComponents: ["@kreuzberg/wasm"],
  },
  {
    label: "Node WebSocket transport",
    sourceLocation: "extensions/ext-node-websocket-ws/deno.json",
    expectedComponents: ["@types/ws", "ws"],
  },
  {
    label: "Redis distributed runtime",
    sourceLocation: "extensions/ext-redis/deno.json",
    expectedComponents: ["@redis/client", "redis"],
  },
] as const;

const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

function hashFromIntegrity(
  integrity: string | undefined,
): { alg: string; content: string } | undefined {
  if (!integrity) return undefined;
  const m = integrity.match(/^sha(256|384|512)-(.*)$/);
  if (!m) return undefined;
  let bytes: string;
  try {
    bytes = atob(m[2]);
  } catch {
    throw new Error(`Invalid SHA-${m[1]} integrity checksum`);
  }
  const canonical = btoa(bytes);
  if (
    bytes.length !== Number(m[1]) / 8 ||
    (m[2] !== canonical && m[2] !== canonical.replaceAll("=", ""))
  ) {
    throw new Error(`Invalid SHA-${m[1]} integrity checksum`);
  }
  return {
    alg: `SHA-${m[1]}`,
    content: Array.from(
      bytes,
      (byte) => byte.codePointAt(0)!.toString(16).padStart(2, "0"),
    ).join(""),
  };
}

export function componentsFromLock(lockText: string): CycloneDXComponent[] {
  const lock = parseLock(lockText);
  const npm = lock.npm ?? {};
  const seen = new Set<string>();
  const components: CycloneDXComponent[] = [];
  for (const [key, info] of Object.entries(npm)) {
    const nv = parseNameVersion(key);
    if (!nv) continue;
    const canonical = `${nv.name}@${nv.version}`;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const hash = hashFromIntegrity(info.integrity);
    components.push({
      type: "library",
      name: nv.name,
      version: nv.version,
      purl: purl(nv.name, nv.version),
      ...(hash ? { hashes: [hash] } : {}),
    });
  }
  return sortComponents(components);
}

function parsePurlNameVersion(
  packageUrl: string,
): { name: string; version: string } | null {
  if (!packageUrl.startsWith("pkg:npm/")) return null;
  const rest = packageUrl.slice("pkg:npm/".length);
  const at = rest.lastIndexOf("@");
  if (at <= 0) return null;
  const name = rest.slice(0, at).split("/").map(decodeURIComponent).join("/");
  const version = rest.slice(at + 1);
  return { name, version };
}

export function componentsFromLockForManifest(
  lockText: string,
  manifestPath: string,
): CycloneDXComponent[] {
  const manifests = manifestsFromLock(lockText, {
    sha: "local",
    ref: "local",
    correlator: "local",
    runId: "local",
  });
  const manifest = manifests[manifestPath];
  if (!manifest) return [];

  const lock = parseLock(lockText);
  const npm = lock.npm ?? {};
  const components: CycloneDXComponent[] = [];
  for (const dependency of Object.values(manifest.resolved)) {
    const nv = parsePurlNameVersion(dependency.package_url);
    if (!nv) continue;
    const lockKey = Object.keys(npm).find((key) => {
      const parsed = parseNameVersion(key);
      return parsed?.name === nv.name && parsed.version === nv.version;
    });
    const hash = lockKey
      ? hashFromIntegrity(npm[lockKey]?.integrity)
      : undefined;
    components.push({
      type: "library",
      name: nv.name,
      version: nv.version,
      purl: dependency.package_url,
      ...(hash ? { hashes: [hash] } : {}),
    });
  }
  return components.sort((a, b) =>
    a.name.localeCompare(b.name) || a.version.localeCompare(b.version)
  );
}

function parseNpmPackageSpec(
  packageSpec: string,
): { name: string; version: string } | null {
  const versionIndex = packageSpec.lastIndexOf("@");
  if (versionIndex <= 0) return null;

  const name = packageSpec.slice(0, versionIndex);
  const version = packageSpec.slice(versionIndex + 1);
  if (!name || !EXACT_SEMVER_RE.test(version)) return null;
  return { name, version };
}

function packageSpecFromEsmShPath(pathname: string): string | null {
  const segments = decodeURIComponent(pathname)
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean);
  if (segments.length === 0) return null;
  return segments[0].startsWith("@")
    ? `${segments[0]}/${segments[1] ?? ""}`
    : segments[0];
}

function parseEsmShNpmPackages(
  target: string,
): Array<{ name: string; version: string }> {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return [];
  }

  if (url.protocol !== "https:" || url.hostname !== "esm.sh") return [];

  const packages: Array<{ name: string; version: string }> = [];
  const packageSpec = packageSpecFromEsmShPath(url.pathname);
  if (packageSpec) {
    const npmPackage = parseNpmPackageSpec(packageSpec);
    if (npmPackage) packages.push(npmPackage);
  }

  for (const depsValue of url.searchParams.getAll("deps")) {
    for (const depSpec of depsValue.split(",")) {
      const npmPackage = parseNpmPackageSpec(depSpec.trim());
      if (npmPackage) packages.push(npmPackage);
    }
  }

  return packages;
}

export function componentsFromEsmShImports(
  imports: Record<string, string> = {},
  options: { onlySpecifiers?: Set<string> } = {},
): CycloneDXComponent[] {
  const components = new Map<string, CycloneDXComponent>();

  for (const [specifier, target] of Object.entries(imports)) {
    if (options.onlySpecifiers && !options.onlySpecifiers.has(specifier)) {
      continue;
    }
    for (const npmPackage of parseEsmShNpmPackages(target)) {
      const key = `${npmPackage.name}@${npmPackage.version}`;
      if (components.has(key)) continue;
      components.set(key, {
        type: "library",
        name: npmPackage.name,
        version: npmPackage.version,
        purl: purl(npmPackage.name, npmPackage.version),
      });
    }
  }

  return sortComponents([...components.values()]);
}

export function componentsForManifestBoundary(
  lockText: string,
  manifestPath: string,
  inputs: DependencyBoundaryInputs = {},
): CycloneDXComponent[] {
  return dedupeComponents([
    ...componentsFromLockForManifest(lockText, manifestPath),
    ...(inputs.vendorComponentsByManifest?.[manifestPath] ?? []),
    ...componentsFromEsmShImports(
      inputs.manifestImportsByPath?.[manifestPath] ?? {},
    ),
  ]);
}

function dedupeComponents(
  components: CycloneDXComponent[],
): CycloneDXComponent[] {
  const byPurl = new Map<string, CycloneDXComponent>();
  for (const component of components) {
    byPurl.set(component.purl, component);
  }
  return sortComponents([...byPurl.values()]);
}

function sortComponents(
  components: CycloneDXComponent[],
): CycloneDXComponent[] {
  return components.toSorted((a, b) =>
    a.name.localeCompare(b.name) || a.version.localeCompare(b.version)
  );
}

function normalizeWorkspaceMemberPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "").replace(
    /(?<!\/)\/+$/,
    "",
  );
}

export function workspaceMembersFromDenoConfig(
  config: { workspace?: unknown },
): string[] {
  if (!Array.isArray(config.workspace)) return [];
  return config.workspace
    .filter((entry): entry is string => typeof entry === "string")
    .map(normalizeWorkspaceMemberPath)
    .filter((entry) => entry.length > 0)
    .sort(compareCodeUnits);
}

/** Code-unit ordering keeps output byte-stable across locales. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function outputFileNameForManifest(manifestPath: string): string {
  if (manifestPath === "deno.json") return "core.json";
  if (manifestPath === "cli/deno.json") return "cli.json";
  if (manifestPath === "react/deno.json") return "react.json";
  const extensionMatch = manifestPath.match(
    /^extensions\/([^/]+)\/deno\.json$/,
  );
  if (extensionMatch) return `${extensionMatch[1]}.json`;
  return `${
    manifestPath.replace(/\/deno\.json$/, "").replaceAll("/", "-")
  }.json`;
}

function joinOutputPath(outputDir: string, fileName: string): string {
  return `${outputDir.replace(/(?<!\/)\/+$/, "")}/${fileName}`;
}

export function sbomOutputsForAllManifests(
  lockText: string,
  options: ManifestGenerationOptions & DependencyBoundaryInputs & {
    outputDir: string;
  },
): SbomOutput[] {
  const manifests = manifestsFromLock(lockText, {
    sha: "local",
    ref: "local",
    correlator: "local",
    runId: "local",
  }, { workspaceMembers: options.workspaceMembers });

  const manifestPaths = Object.keys(manifests).sort((left, right) => {
    if (left === "deno.json") return -1;
    if (right === "deno.json") return 1;
    if (left === "cli/deno.json") return -1;
    if (right === "cli/deno.json") return 1;
    return left.localeCompare(right);
  });

  const boundaryOutputs = manifestPaths.map((manifestPath) => ({
    path: joinOutputPath(
      options.outputDir,
      outputFileNameForManifest(manifestPath),
    ),
    componentName: `veryfront:${manifestPath}`,
    components: componentsForManifestBoundary(lockText, manifestPath, options),
  }));
  const allComponents = dedupeComponents([
    ...componentsFromLock(lockText),
    ...boundaryOutputs.flatMap((output) => output.components),
  ]);

  const leadingOutputs = boundaryOutputs.filter((output) =>
    output.componentName === "veryfront:deno.json" ||
    output.componentName === "veryfront:cli/deno.json"
  );
  const remainingOutputs = boundaryOutputs.filter((output) =>
    output.componentName !== "veryfront:deno.json" &&
    output.componentName !== "veryfront:cli/deno.json"
  );
  const reactOutputs = remainingOutputs.filter((output) =>
    output.componentName === "veryfront:react/deno.json"
  );
  const nonReactOutputs = remainingOutputs.filter((output) =>
    output.componentName !== "veryfront:react/deno.json"
  );

  return [
    {
      path: joinOutputPath(options.outputDir, "all.json"),
      componentName: "veryfront",
      components: allComponents,
    },
    ...leadingOutputs,
    ...reactOutputs,
    ...nonReactOutputs,
  ];
}

function manifestGroup(
  manifestPath: string,
): DependencyIndexManifest["group"] {
  if (manifestPath === "deno.json") return "core";
  if (manifestPath === "cli/deno.json") return "cli";
  if (manifestPath === "react/deno.json") return "react";
  if (manifestPath.startsWith("extensions/")) return "extension";
  return "workspace";
}

function manifestPathsFromLock(
  lockText: string,
  options: ManifestGenerationOptions = {},
): string[] {
  const manifests = manifestsFromLock(lockText, {
    sha: "local",
    ref: "local",
    correlator: "local",
    runId: "local",
  }, { workspaceMembers: options.workspaceMembers });

  return Object.keys(manifests).sort((left, right) => {
    if (left === "deno.json") return -1;
    if (right === "deno.json") return 1;
    if (left === "cli/deno.json") return -1;
    if (right === "cli/deno.json") return 1;
    return left.localeCompare(right);
  });
}

export function dependencyIndexForAllManifests(
  lockText: string,
  options: ManifestGenerationOptions & DependencyBoundaryInputs = {},
): DependencyIndex {
  const manifestEntries = manifestPathsFromLock(lockText, options).map(
    (manifestPath) => ({
      manifestPath,
      components: componentsForManifestBoundary(
        lockText,
        manifestPath,
        options,
      ),
    }),
  );
  const leadingEntries = manifestEntries.filter(({ manifestPath }) =>
    manifestPath === "deno.json" || manifestPath === "cli/deno.json"
  );
  const remainingEntries = manifestEntries.filter(({ manifestPath }) =>
    manifestPath !== "deno.json" && manifestPath !== "cli/deno.json"
  );
  const reactEntries = remainingEntries.filter(({ manifestPath }) =>
    manifestPath === "react/deno.json"
  );
  const nonReactEntries = remainingEntries.filter(({ manifestPath }) =>
    manifestPath !== "react/deno.json"
  );
  const orderedEntries = [
    ...leadingEntries,
    ...reactEntries,
    ...nonReactEntries,
  ];

  return {
    generatedBy: "generate-sbom",
    manifests: orderedEntries.map(({ manifestPath, components }) => {
      return {
        sourceLocation: manifestPath,
        group: manifestGroup(manifestPath),
        componentCount: components.length,
        components: components.map((component) => ({
          name: component.name,
          version: component.version,
          purl: component.purl,
        })),
      };
    }),
  };
}

function boundaryLabel(manifest: DependencyIndexManifest): string {
  if (manifest.group === "core") return "Core";
  if (manifest.group === "cli") return "CLI";
  if (manifest.group === "react") return "React";
  if (manifest.group === "extension") return "Extension";
  return "Workspace";
}

function titleCaseFirst(value: string): string {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}

function markdownTableCell(value: string): string {
  return value.replaceAll("|", "\\|");
}

function markdownCode(value: string): string {
  return `\`${value.replaceAll("`", "\\`")}\``;
}

function sensitiveBoundaryForSource(
  sourceLocation: string,
): typeof SENSITIVE_DEPENDENCY_BOUNDARIES[number] | undefined {
  return SENSITIVE_DEPENDENCY_BOUNDARIES.find((boundary) =>
    boundary.sourceLocation === sourceLocation
  );
}

function dependencySummaryNote(manifest: DependencyIndexManifest): string {
  const sensitiveBoundary = sensitiveBoundaryForSource(
    manifest.sourceLocation,
  );
  if (sensitiveBoundary) return `Sensitive: ${sensitiveBoundary.label}`;
  if (
    (manifest.group === "core" || manifest.group === "cli") &&
    manifest.componentCount === 0
  ) {
    return "Third-party free";
  }
  if (manifest.group === "react") return "React runtime boundary";
  if (manifest.group === "extension") return "Extension boundary";
  return "Workspace boundary";
}

export function dependencySummaryMarkdown(index: DependencyIndex): string {
  const lines = [
    "# Dependency summary",
    "",
    "Generated from `dependencies-by-manifest.json`.",
    "",
    "## Boundaries",
    "",
    "| Boundary | Source | Components | Notes |",
    "| --- | --- | ---: | --- |",
  ];

  for (const manifest of index.manifests) {
    lines.push(
      `| ${boundaryLabel(manifest)} | ${
        markdownCode(manifest.sourceLocation)
      } | ${manifest.componentCount} | ${
        markdownTableCell(dependencySummaryNote(manifest))
      } |`,
    );
  }

  lines.push(
    "",
    "## Sensitive boundaries",
    "",
    "| Class | Source | Components | Expected packages |",
    "| --- | --- | ---: | --- |",
  );

  const manifestsBySource = new Map(
    index.manifests.map((manifest) => [manifest.sourceLocation, manifest]),
  );
  for (const boundary of SENSITIVE_DEPENDENCY_BOUNDARIES) {
    const manifest = manifestsBySource.get(boundary.sourceLocation);
    lines.push(
      `| ${titleCaseFirst(boundary.label)} | ${
        markdownCode(boundary.sourceLocation)
      } | ${manifest?.componentCount ?? 0} | ${
        boundary.expectedComponents.map(markdownCode).join(", ")
      } |`,
    );
  }

  return `${lines.join("\n")}\n`;
}

export async function importsByWorkspaceManifest(
  workspaceMembers: string[],
): Promise<Record<string, Record<string, string>>> {
  const importsByManifest: Record<string, Record<string, string>> = {};
  for (const workspaceMember of workspaceMembers) {
    const manifestPath = `${workspaceMember}/deno.json`;
    try {
      const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
      if (manifest.imports && typeof manifest.imports === "object") {
        importsByManifest[manifestPath] = manifest.imports;
      }
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) continue;
      throw error;
    }
  }
  return importsByManifest;
}

/**
 * Resolve the SBOM timestamp.
 *
 * A release pipeline passes the commit time as `--source-date-epoch`, so that
 * building the same commit twice yields the same bytes. Without it the SBOM is
 * stamped with the current time.
 */
export function sbomTimestamp(sourceDateEpoch: string | undefined): string {
  if (sourceDateEpoch === undefined) return new Date().toISOString();
  if (!/^(0|[1-9]\d{0,11})$/.test(sourceDateEpoch)) {
    throw new Error(
      "--source-date-epoch requires whole seconds since the Unix epoch",
    );
  }
  return new Date(Number(sourceDateEpoch) * 1000).toISOString();
}

/** A UUID derived from the SHA-256 of `text` (RFC 9562 version 8). */
async function contentUuid(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  const bytes = digest.slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

/**
 * Build one CycloneDX document.
 *
 * The serial number is derived from the rest of the document, so equal inputs
 * and an equal timestamp give byte-identical output. A rerun of a release job
 * can then be compared with the release it already published.
 */
export async function buildSbom(
  denoConfig: { name?: string; version?: string },
  componentName: string,
  components: CycloneDXComponent[],
  timestamp: string,
) {
  const body = {
    metadata: {
      timestamp,
      component: {
        "bom-ref": "veryfront",
        type: "application",
        name: componentName,
        version: denoConfig.version ?? "0.0.0",
      },
      tools: [{ name: "generate-sbom", version: "1.2.0" }],
    },
    components: components.map((c) => ({
      "bom-ref": `${c.name}@${c.version}`,
      ...c,
    })),
    dependencies: [
      {
        ref: "veryfront",
        dependsOn: components.map((c) => `${c.name}@${c.version}`),
      },
    ],
  };
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    serialNumber: `urn:uuid:${await contentUuid(JSON.stringify(body))}`,
    ...body,
  };
}

async function writeSbom(outputPath: string, sbom: unknown): Promise<void> {
  await writeTextOutput(outputPath, JSON.stringify(sbom, null, 2) + "\n");
}

async function writeTextOutput(
  outputPath: string,
  text: string,
): Promise<void> {
  const outputDir = outputPath.substring(0, outputPath.lastIndexOf("/"));
  if (outputDir) {
    await Deno.mkdir(outputDir, { recursive: true });
  }
  await Deno.writeTextFile(outputPath, text);
}

const GENERATE_SBOM_USAGE = [
  "Usage: deno run --allow-read --allow-write scripts/build/generate-sbom.ts [--lock path] [--output path]",
  "       deno run --allow-read --allow-write scripts/build/generate-sbom.ts --all-manifests --output-dir dist/sbom",
  "       deno run --allow-read --allow-write scripts/build/generate-sbom.ts --manifest extensions/ext-sandbox-shell-tools/deno.json --output dist/sbom-ext-sandbox-shell-tools.json",
  "Options: --source-date-epoch <seconds>  stamp the SBOM with this time, for reproducible output",
].join("\n");

function exitUsage(message: string): never {
  console.error(`Error: ${message}`);
  console.error(GENERATE_SBOM_USAGE);
  Deno.exit(2);
}

function requireNonEmptyPath(value: unknown, flag: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    exitUsage(`${flag} requires a non-empty path`);
  }
  return value;
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    boolean: ["all-manifests"],
    string: ["lock", "manifest", "output", "output-dir", "source-date-epoch"],
    default: {
      lock: "deno.lock",
      output: "dist/sbom.json",
      "output-dir": "dist/sbom",
    },
  });

  const lockPath = requireNonEmptyPath(args.lock, "--lock");
  let timestamp: string;
  try {
    timestamp = sbomTimestamp(args["source-date-epoch"]);
  } catch (error) {
    exitUsage(error instanceof Error ? error.message : String(error));
  }
  const denoConfig = JSON.parse(await Deno.readTextFile("deno.json"));
  const lockText = await Deno.readTextFile(lockPath);

  if (args["all-manifests"]) {
    const workspaceMembers = workspaceMembersFromDenoConfig(denoConfig);
    const manifestImportsByPath = await importsByWorkspaceManifest(
      workspaceMembers,
    );
    const vendorComponentsByManifest =
      await vendorComponentsByWorkspaceManifest(workspaceMembers);
    const outputs = sbomOutputsForAllManifests(lockText, {
      outputDir: args["output-dir"],
      workspaceMembers,
      manifestImportsByPath,
      vendorComponentsByManifest,
    });
    const dependencyIndex = dependencyIndexForAllManifests(lockText, {
      workspaceMembers,
      manifestImportsByPath,
      vendorComponentsByManifest,
    });
    await writeSbom(
      joinOutputPath(args["output-dir"], "dependencies-by-manifest.json"),
      dependencyIndex,
    );
    console.log(
      `✅ Generated dependency index: ${
        joinOutputPath(args["output-dir"], "dependencies-by-manifest.json")
      }`,
    );
    await writeTextOutput(
      joinOutputPath(args["output-dir"], "dependency-summary.md"),
      dependencySummaryMarkdown(dependencyIndex),
    );
    console.log(
      `✅ Generated dependency summary: ${
        joinOutputPath(args["output-dir"], "dependency-summary.md")
      }`,
    );
    for (const output of outputs) {
      await writeSbom(
        output.path,
        await buildSbom(
          denoConfig,
          output.componentName,
          output.components,
          timestamp,
        ),
      );
      console.log(
        `✅ Generated SBOM: ${output.path}`,
      );
      console.log(
        `   ${output.components.length} components, CycloneDX 1.5 format`,
      );
    }
    Deno.exit(0);
  }

  const manifestPath = args.manifest === "react"
    ? "react/deno.json"
    : args.manifest;
  const selectedMembers = manifestPath
    ? workspaceMembersFromDenoConfig(denoConfig).filter((member) =>
      member + "/deno.json" === manifestPath
    )
    : [];
  const boundaryInputs = {
    vendorComponentsByManifest: manifestPath
      ? await vendorComponentsByWorkspaceManifest(selectedMembers)
      : {},
    manifestImportsByPath: manifestPath
      ? await importsByWorkspaceManifest(selectedMembers)
      : {},
  };
  // Lock-only mode inventories only the selected artifact lock. Source distributions
  // belong to explicitly selected workspace boundaries or the all-manifests catalogue.
  const components = manifestPath
    ? componentsForManifestBoundary(lockText, manifestPath, boundaryInputs)
    : componentsFromLock(lockText);
  const componentName = manifestPath
    ? `${denoConfig.name ?? "veryfront"}:${manifestPath}`
    : denoConfig.name ?? "veryfront";
  const outputPath = args.output;
  await writeSbom(
    outputPath,
    await buildSbom(denoConfig, componentName, components, timestamp),
  );

  console.log(`✅ Generated SBOM: ${outputPath}`);
  console.log(`   ${components.length} components, CycloneDX 1.5 format`);
}
