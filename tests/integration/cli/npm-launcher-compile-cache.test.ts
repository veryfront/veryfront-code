import { assertEquals } from "#std/assert";
import { describe, it } from "#std/testing/bdd";
import { join } from "#std/path";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";

const wrapper = await Deno.readTextFile(
  new URL("../../../scripts/build/bin-wrapper.js", import.meta.url),
);
const engine = await Deno.readTextFile(
  new URL("../../../scripts/build/node-engine-precondition.js", import.meta.url),
);

/** A stub CLI that reports the compile cache directory Node is using, if any. */
const reportingCli =
  'import { getCompileCacheDir } from "node:module"; console.log(JSON.stringify({ cacheDir: getCompileCacheDir() ?? null }));';

async function installPackage(directory: string): Promise<void> {
  await Deno.mkdir(join(directory, "bin"), { recursive: true });
  await Deno.mkdir(join(directory, "esm", "cli"), { recursive: true });
  await Deno.writeTextFile(
    join(directory, "package.json"),
    JSON.stringify({
      name: "veryfront",
      type: "module",
      bin: { veryfront: "bin/veryfront.js" },
      exports: { ".": { import: "./esm/cli/main.js" } },
    }),
  );
  await Deno.writeTextFile(join(directory, "bin", "veryfront.js"), wrapper);
  await Deno.writeTextFile(join(directory, "bin", "node-engine-precondition.js"), engine);
  await Deno.writeTextFile(join(directory, "esm", "_dnt.polyfills.js"), "");
  await Deno.writeTextFile(join(directory, "esm", "cli", "main.js"), reportingCli);
}

async function runLauncher(
  options: { projectInstall: boolean; env?: Record<string, string> },
): Promise<{ cacheDir: string | null; tmp: string }> {
  const root = await makeTempDir({ prefix: "vf-cli-compile-cache-" });
  try {
    const global = join(root, "global", "veryfront");
    const project = join(root, "project");
    const tmp = join(root, "tmp");
    await Deno.mkdir(tmp, { recursive: true });
    await Deno.mkdir(project, { recursive: true });
    await Deno.writeTextFile(join(project, "package.json"), JSON.stringify({ type: "module" }));
    await installPackage(global);
    if (options.projectInstall) await installPackage(join(project, "node_modules", "veryfront"));

    const env = Deno.env.toObject();
    delete env.NODE_COMPILE_CACHE;
    delete env.NODE_DISABLE_COMPILE_CACHE;
    const result = await new Deno.Command("node", {
      args: [join(global, "bin", "veryfront.js"), "--version"],
      cwd: project,
      clearEnv: true,
      env: { ...env, TMPDIR: tmp, ...options.env },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    const { cacheDir } = JSON.parse(new TextDecoder().decode(result.stdout));
    return { cacheDir, tmp };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

describe("npm launcher compile cache", () => {
  it("enables Node's compile cache before the packaged CLI loads", async () => {
    const { cacheDir, tmp } = await runLauncher({ projectInstall: false });

    assertEquals(typeof cacheDir, "string");
    // Node's default cache location is under the temporary directory.
    assertEquals(cacheDir!.startsWith(join(tmp, "node-compile-cache")), true, `${cacheDir}`);
  });

  it("enables Node's compile cache before a project's own CLI loads", async () => {
    const { cacheDir } = await runLauncher({ projectInstall: true });

    assertEquals(typeof cacheDir, "string");
  });

  it("leaves the cache off when the user sets NODE_DISABLE_COMPILE_CACHE", async () => {
    const { cacheDir } = await runLauncher({
      projectInstall: false,
      env: { NODE_DISABLE_COMPILE_CACHE: "1" },
    });

    assertEquals(cacheDir, null);
  });
});
