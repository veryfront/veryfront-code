import { dirname, join, relative, resolve } from "#std/path";

/**
 * Extension packages published with their npm dependencies bundled in.
 *
 * `veryfront serve` loads both during startup. Node resolves, reads and links
 * every ES module separately, so their 450 small third-party modules cost more
 * to load than to run. Bundling keeps every import static and evaluated at the
 * same point as before.
 */
export const PREBUNDLED_EXTENSION_PACKAGES: ReadonlySet<string> = new Set([
  "@veryfront/ext-css-tailwind",
  "@veryfront/ext-parser-babel",
]);

/** Packages that must stay shared with the framework or load on demand. */
const EXTERNAL_IMPORTS = [
  "veryfront",
  "veryfront/*",
  "@veryfront/*",
  "@deno/shim-deno",
  "@deno/shim-crypto",
  // Optional for `debug`, which catches the missing package.
  "supports-color",
];

/** Bundled CommonJS modules call `require` for Node builtins. */
const REQUIRE_BANNER = 'import{createRequire as __veryfrontCreateRequire}from"node:module";' +
  "const require=__veryfrontCreateRequire(import.meta.url);\n";

const BUNDLED_PACKAGE_PATTERNS = [
  // Deno's npm cache: <registry>/<name>/<version>/...
  /^.*\/registry\.npmjs\.org\/(?:@[^/]+\/)?[^/]+\/\d+\.\d+\.\d+[^/]*(?=\/)/,
  // A local node_modules directory: .deno/<id>/node_modules/<name>/...
  /^.*\/node_modules\/\.deno\/[^/]+\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/,
];

/** The npm package directory that holds a bundled source file. */
export function bundledPackageDirectory(sourcePath: string): string | undefined {
  const path = sourcePath.replaceAll("\\", "/");
  for (const pattern of BUNDLED_PACKAGE_PATTERNS) {
    const match = pattern.exec(path);
    if (match) return match[0];
  }
  return undefined;
}

/** Replace each package entry point with a bundle that resolves from `deno.lock`. */
export async function prebundleExtensionPackage(input: {
  rootDir: string;
  manifestDir: string;
  outDir: string;
  /** Package-relative entry points such as `./esm/index.js`. */
  entryPoints: readonly string[];
  /** Exact dependency versions from the extension manifest. */
  dependencies: Readonly<Record<string, string>>;
}): Promise<void> {
  const entries = input.entryPoints.map((entry) => resolve(input.outDir, entry));
  const entryDir = dirname(entries[0]!);
  if (entries.some((entry) => dirname(entry) !== entryDir)) {
    throw new Error("Prebundled extension entry points must share one directory");
  }

  const bundleDir = await Deno.makeTempDir({ prefix: "veryfront-extension-bundle-" });
  try {
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "bundle",
        "--frozen",
        "--config",
        join(input.rootDir, "deno.json"),
        "--platform=deno",
        "--format=esm",
        "--code-splitting",
        // Minified output also omits the build machine's module paths.
        "--minify",
        "--keep-names",
        // Names the bundled packages. The maps are not published.
        "--sourcemap=external",
        ...EXTERNAL_IMPORTS.flatMap((specifier) => ["--external", specifier]),
        "--outdir",
        bundleDir,
        ...entries,
      ],
      cwd: input.rootDir,
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!result.success) {
      throw new Error(
        `Bundling ${input.manifestDir} failed:\n${new TextDecoder().decode(result.stderr)}`,
      );
    }

    const packageDirs = new Set<string>();
    for await (const file of Deno.readDir(bundleDir)) {
      const path = join(bundleDir, file.name);
      if (!file.name.endsWith(".map")) {
        await Deno.writeTextFile(
          join(entryDir, file.name),
          REQUIRE_BANNER + await Deno.readTextFile(path),
        );
        continue;
      }
      const { sources } = JSON.parse(await Deno.readTextFile(path)) as { sources: string[] };
      for (const source of sources) {
        const packageDir = bundledPackageDirectory(resolve(bundleDir, source));
        if (packageDir) packageDirs.add(packageDir);
      }
    }
    await Deno.writeTextFile(
      join(input.outDir, "esm", "THIRD_PARTY_LICENSES.txt"),
      await collectBundledLicenses(packageDirs, input.dependencies),
    );
    console.log(
      `📦 Bundled the npm dependencies of ${relative(input.rootDir, input.outDir)}`,
    );
  } finally {
    await Deno.remove(bundleDir, { recursive: true });
  }
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

async function readBundledManifest(
  packageDir: string,
): Promise<{ name: string; version: string } | undefined> {
  try {
    return JSON.parse(await Deno.readTextFile(join(packageDir, "package.json")));
  } catch (error) {
    // Source maps published by a dependency can name files it does not ship.
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

async function readLicenseText(packageDir: string, identity: string): Promise<string> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(packageDir)) {
    if (entry.isFile && /^licen[cs]e(?:[.-]|$)/i.test(entry.name)) names.push(entry.name);
  }
  if (names.length === 0) throw new Error(`Bundled package ${identity} has no license file`);
  names.sort(compareText);
  const texts = await Promise.all(names.map((name) => Deno.readTextFile(join(packageDir, name))));
  return texts.map((text) => text.trim()).join("\n\n");
}

/**
 * Join the license text of every bundled package. Fails when one has none, or
 * when a bundled dependency is not the version the extension manifest pins.
 */
export async function collectBundledLicenses(
  packageDirs: Iterable<string>,
  dependencies: Readonly<Record<string, string>> = {},
): Promise<string> {
  const names = new Set<string>();
  const sections = new Map<string, string>();
  for (const packageDir of packageDirs) {
    const manifest = await readBundledManifest(packageDir);
    if (!manifest) continue;
    const identity = `${manifest.name}@${manifest.version}`;
    names.add(manifest.name);
    if (sections.has(identity)) continue;
    sections.set(identity, `${identity}\n\n${await readLicenseText(packageDir, identity)}\n`);
  }
  if (sections.size === 0) throw new Error("No bundled npm package was found");
  for (const [name, version] of Object.entries(dependencies)) {
    if (names.has(name) && !sections.has(`${name}@${version}`)) {
      throw new Error(`The bundle does not contain the pinned ${name}@${version}`);
    }
  }
  return [...sections].sort(([left], [right]) => compareText(left, right))
    .map(([, section]) => section).join(`\n${"-".repeat(72)}\n\n`);
}
