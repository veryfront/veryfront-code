/**
 * Release script for Veryfront
 *
 * Usage:
 *   deno task release          # patch (default)
 *   deno task release minor
 *   deno task release 1.2.3
 */

import { createFileSystem } from "../src/platform/compat/fs.ts";
import { rewriteWorkspacePackageVersion } from "./lib/workspace-package-version.ts";
import {
  bumpDenoJsonVersion,
  bumpVersionAssignments,
  getNewVersion,
} from "./release-version.ts";
import { assertReleaseAllowed } from "./release-policy.mjs";
import { exit, getArgs } from "../src/platform/compat/process.ts";
import { promptUser } from "../cli/utils/index.ts";

type PathModule = {
  resolve: (...paths: string[]) => string;
  join: (...paths: string[]) => string;
};

type ParseArgsFn = (
  args: string[],
  options?: Record<string, unknown>,
) => { _: Array<string | number>; [key: string]: unknown };

type ChildProcessModule = {
  spawn: (
    command: string,
    args?: string[],
    options?: Record<string, unknown>,
  ) => { on: (event: string, listener: (...args: unknown[]) => void) => void };
};

const isDenoRuntime = typeof Deno !== "undefined";

let pathMod: PathModule | null = null;
let childProcess: ChildProcessModule | null = null;
let parseArgsFn: ParseArgsFn | null = null;
let args: ReturnType<ParseArgsFn>;
let versionArg: string | null = null;
let DRY_RUN = false;

async function loadDeps(): Promise<void> {
  if (isDenoRuntime) {
    const pathModule = await import("#std/path");
    const { parseArgs } = await import("#std/flags");
    pathMod = pathModule;
    parseArgsFn = parseArgs as ParseArgsFn;
    return;
  }

  const [pathModule, childProcessModule, mriModule] = await Promise.all([
    import("node:path"),
    import("node:child_process"),
    import("mri"),
  ]);

  pathMod = pathModule;
  childProcess = childProcessModule as ChildProcessModule;
  parseArgsFn = (mriModule as { default?: ParseArgsFn }).default ?? (mriModule as ParseArgsFn);
}

function getPath(): PathModule {
  if (!pathMod) {
    throw new Error("Path module not initialized");
  }
  return pathMod;
}

const fs = createFileSystem();

async function runCommand(cmd: string[], cwd?: string) {
	console.log(`$ ${cmd.join(" ")}`);
	if (DRY_RUN) return;

	const commandName = cmd[0];
	if (!commandName) {
		throw new Error("Command cannot be empty");
	}

  if (isDenoRuntime) {
    // @ts-ignore - Deno global
    const command = new Deno.Command(commandName, {
      args: cmd.slice(1),
      cwd,
      stdout: "inherit",
      stderr: "inherit",
      env: Deno.env.toObject(), // Pass current environment variables
    });
    const status = await command.output();
    if (!status.success) {
      console.error(`Command failed: ${cmd.join(" ")}`);
      exit(1);
    }
  } else if (childProcess) {
    const nativeChildProcess = childProcess;
    // Node.js
    await new Promise<void>((resolve, reject) => {
      const child = nativeChildProcess.spawn(commandName, cmd.slice(1), {
        cwd,
        stdio: "inherit",
      });
      child.on("error", (error) => reject(error));
      child.on("close", (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`Command failed with exit code ${code}`));
        }
      });
    }).catch((error) => {
      console.error(`Command failed: ${cmd.join(" ")}\n`, error.message ?? error);
      exit(1);
    });
  } else {
    throw new Error("Unsupported runtime for command execution.");
  }
}

interface ExampleVersionManifest {
	dependencies?: { veryfront?: unknown };
	devDependencies?: { veryfront?: unknown };
}

function updateExampleDependencies(json: ExampleVersionManifest, newVersion: string): boolean {
	let changed = false;
	if (json.dependencies?.veryfront) {
		json.dependencies.veryfront = `^${newVersion}`;
		changed = true;
	}
	if (json.devDependencies?.veryfront) {
		json.devDependencies.veryfront = `^${newVersion}`;
		changed = true;
	}
	return changed;
}

async function updateExampleVersions(newVersion: string) {
	console.log("\n📝 Updating examples versions...");
	const examplesDir = getPath().resolve("examples");

	if (!await fs.exists(examplesDir)) return;
	for await (const entry of fs.readDir(examplesDir)) {
		if (!entry.isDirectory) continue;
		const packageJsonPath = getPath().join(examplesDir, entry.name, "package.json");
		if (!await fs.exists(packageJsonPath)) continue;
		try {
			const content = await fs.readTextFile(packageJsonPath);
			const json = JSON.parse(content);
			if (!updateExampleDependencies(json, newVersion)) continue;
			if (DRY_RUN) {
				console.log(`  [DRY RUN] Would update ${entry.name} to ${newVersion}`);
			} else {
				await fs.writeTextFile(
					packageJsonPath,
					JSON.stringify(json, null, 2) + "\n",
				);
				console.log(`  ✓ Updated ${entry.name}`);
			}
		} catch (e) {
			console.warn(`  ⚠ Failed to update ${entry.name}:`, e);
		}
	}
}

function rewriteTemplateVersions(content: string, newVersion: string): string {
	const regex1 = /veryfront:\s*"[\^~]?[\d.]+",/g;
	const regex2 = /"veryfront":\s*"npm:veryfront@[\^~]?[\d.]+"/g;
	const regex3 = /"veryfront\/":\s*"npm:veryfront@[\^~]?[\d.]+\/"/g;

	let newContent = bumpVersionAssignments(content, newVersion);
	if (regex1.test(newContent)) {
		newContent = newContent.replace(regex1, `veryfront: "^${newVersion}",`);
	}
	if (regex2.test(newContent)) {
		newContent = newContent.replace(
			regex2,
			`"veryfront": "npm:veryfront@^${newVersion}"`,
		);
	}
	if (regex3.test(newContent)) {
		newContent = newContent.replace(
			regex3,
			`"veryfront/": "npm:veryfront@^${newVersion}/"`,
		);
	}
	return newContent;
}

async function updateTemplates(newVersion: string) {
	console.log("\n📝 Updating template versions...");
	const filesToUpdate = [
		"cli/commands/init/config-generator.ts",
		"src/core/utils/constants/cdn.ts",
		"src/utils/version.ts",
		"src/utils/version-constant.ts",
	];

	for (const filePath of filesToUpdate) {
		const fullPath = getPath().resolve(filePath);
		if (await fs.exists(fullPath)) {
			try {
				const content = await fs.readTextFile(fullPath);
				const newContent = rewriteTemplateVersions(content, newVersion);
				if (newContent !== content) {
					if (DRY_RUN) {
						console.log(`  [DRY RUN] Would update ${filePath}`);
					} else {
						await fs.writeTextFile(fullPath, newContent);
						console.log(`  ✓ Updated ${filePath}`);
					}
				}
			} catch (e) {
				console.warn(`  ⚠ Failed to update ${filePath}:`, e);
			}
		}
	}
}

function requireReleaseConfirmation(confirmation: string | null | undefined): void {
	if (confirmation?.toLowerCase() !== "y") {
		console.log("Aborted.");
		exit(0);
	}
}

function validateReleaseManifest(denoJson: { name?: unknown }): void {
	if (typeof denoJson.name !== "string" || !denoJson.name) {
		throw new Error("deno.json must define a non-empty package name");
	}
}

async function runRelease() {
	const denoJsonPath = getPath().resolve("deno.json");
	const denoJson = JSON.parse(await fs.readTextFile(denoJsonPath));
	const currentVersion = denoJson.version;

	console.log(`Current version: ${currentVersion}`);
	const newVersion = getNewVersion(currentVersion, versionArg!);
	console.log(`Target version:  ${newVersion}`);
	assertReleaseAllowed(newVersion, "Release target");

	if (DRY_RUN) {
		console.log("DRY RUN: No changes will be made.");
	} else if (!args.yes) {
		const confirm = await promptUser("Continue? [y/N]");
		requireReleaseConfirmation(confirm);
	}

	// 1. Run tests
	if (!args["no-test"]) {
		console.log("\n🧪 Running tests...");
		await runCommand(["deno", "task", "test"]);
	}

	// 2. Update deno.json
	console.log("\n📝 Updating version in deno.json...");
	if (!DRY_RUN) {
		// Rewrite the version in place rather than re-serialising the parsed
		// object. JSON.stringify reflows the whole file -- it expands inline
		// arrays such as `"dependencies": ["build:npm"]` across several lines --
		// which buries the one meaningful line under unrelated churn that then
		// has to be reverted by hand.
		const source = await fs.readTextFile(denoJsonPath);
		validateReleaseManifest(denoJson);
		const lockPath = getPath().resolve("scripts/deno.lock");
		const lockSource = await fs.readTextFile(lockPath);
		const nextLockSource = rewriteWorkspacePackageVersion(
			lockSource,
			`jsr:${denoJson.name}@${currentVersion}`,
			`jsr:${denoJson.name}@${newVersion}`,
		);
		await fs.writeTextFile(denoJsonPath, bumpDenoJsonVersion(source, newVersion));
		if (nextLockSource !== lockSource) await fs.writeTextFile(lockPath, nextLockSource);
		denoJson.version = newVersion;
	}

	await runCommand(["deno", "task", "release:changelog"]);

	// 2.5 Update examples
	await updateExampleVersions(newVersion);

	// 2.6 Update templates
	await updateTemplates(newVersion);

	// 3. Verify distributable artifacts locally (CI will rebuild on publish)
	if (!args["no-build"]) {
		console.log("\n📦 Verifying distribution artifacts (binary + npm package)...");
		await runCommand(["deno", "task", "verify:dist"]);
	}

	// 3.5 Regenerate artifacts that embed the version.
	//
	// hydration-runtime.generated.ts is a prebundled artifact carrying its own
	// `var VERSION = "..."`, so a regex bump cannot reach it. Left stale it
	// disagrees with version-constant.ts, and `generate:manifests:check` fails
	// the required typecheck shard -- blocking the publish this task exists to
	// perform. Every release before this ran `deno task generate` by hand.
	console.log("\n🔧 Regenerating version-embedding artifacts...");
	await runCommand(["deno", "task", "generate"]);

	// The stable publisher rejects an existing tag and tags the tested merge itself.
	console.log("\n📦 Committing release...");
	await runCommand(["git", "add", "."]);
	await runCommand(["git", "commit", "-m", `Release v${newVersion}`]);

	if (!args["no-publish"]) {
		if (DRY_RUN) {
			console.log("\n🚀 [DRY RUN] Would push the release branch to GitHub");
		} else {
			const response = await promptUser("\n🚀 Push the release branch to GitHub? [y/N]");
			const shouldPush = args.yes || response?.toLowerCase() === "y";
			if (shouldPush) {
				await runCommand(["git", "push"]);
				console.log(`\n✅ Pushed v${newVersion} - CI publishes after merge to main`);
			} else {
				console.log("\nSkipping push. Run manually:");
				console.log(`  git push`);
			}
		}
	}

	console.log("\n✨ Release preparation complete!");
}

async function main() {
	await loadDeps();

	if (!parseArgsFn) {
		throw new Error("Argument parser not initialized");
	}

	args = parseArgsFn(getArgs(), {
		boolean: ["dry-run", "no-test", "no-build", "no-publish", "yes"],
		alias: { d: "dry-run", y: "yes" },
	});

	versionArg = args._[0]?.toString() ?? "patch";

	DRY_RUN = Boolean(args["dry-run"]);

	await runRelease();
}

if (import.meta.main) {
	main().catch((error) => {
		console.error("Release script failed:", error);
		exit(1);
	});
}
