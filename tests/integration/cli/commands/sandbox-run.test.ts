import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { exists, makeTempDir, remove } from "#veryfront/testing/deno-compat.ts";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runCommand } from "#cli/process-command";
import { runRemoteCommand } from "../../../../cli/commands/sandbox/command.ts";
import { repositoryRoot, syncCheckout } from "../../../../cli/commands/sandbox/sync.ts";

function fixture(remote: string) {
  return {
    uploads: 0,
    async writeFiles(files: { path: string; content: string }[]) {
      for (const { path, content } of files) {
        this.uploads++;
        assert(content.length <= 1_048_576);
        const file = join(remote, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, content);
      }
    },
    async runCommand(command: string) {
      const result = await runCommand("bash", {
        cwd: remote,
        args: ["-c", command],
        capture: true,
      });
      return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", exitCode: result.code };
    },
  };
}

async function withCheckout(
  check: (
    local: string,
    remote: string,
    cache: string,
    sync: () => Promise<string>,
    sandbox: ReturnType<typeof fixture>,
  ) => Promise<void>,
) {
  const temp = await makeTempDir({ prefix: "sandbox-recovery-" });
  try {
    const local = join(await realpath(temp), "local");
    const remote = join(temp, "remote");
    const cache = join(temp, "cache");
    await mkdir(local);
    await mkdir(remote);
    const git = await runCommand("git", { cwd: local, args: ["init", "--quiet"], capture: true });
    assert(git.success);
    const sandbox = fixture(remote);
    await check(local, remote, cache, () => syncCheckout(sandbox, local, cache, "target"), sandbox);
  } finally {
    await remove(temp, { recursive: true });
  }
}

function commandStream(
  sandbox: ReturnType<typeof fixture>,
): Parameters<typeof runRemoteCommand>[0] {
  return {
    async *streamCommand(command: string) {
      const result = await sandbox.runCommand(command);
      yield { type: "stdout", data: result.stdout };
      yield { type: "stderr", data: result.stderr };
      yield { type: "exit", exitCode: result.exitCode };
    },
  };
}

describe("sandbox Git sync", () => {
  it("runs with tracked files and local edits but excludes root and nested Git ignores", () =>
    withCheckout(async (root, _remote, _cache, sync, sandbox) => {
      await mkdir(join(root, "app/node_modules"), { recursive: true });
      await writeFile(join(root, "tracked"), "original\n");
      await writeFile(join(root, "app/edit"), "staged");
      await writeFile(join(root, "app/.env"), "ignored");
      const staged = await runCommand("git", {
        cwd: root,
        args: ["add", "-f", "tracked", "app/edit", "app/.env"],
        capture: true,
      });
      assert(staged.success, staged.stderr);
      await writeFile(join(root, "app/edit"), "uncommitted");
      await writeFile(join(root, ".gitignore"), "node_modules/\n");
      await writeFile(join(root, "app/.gitignore"), ".env\n");
      await writeFile(join(root, "app/node_modules/build"), "ignored");

      const output = { stdout: "", stderr: "" };
      const code = await runRemoteCommand(
        commandStream(sandbox),
        { root, cwd: root, remote: await sync() },
        ["sh", "-c", "LC_ALL=C ls -A app && cat tracked app/edit"],
        (channel, data) => output[channel] += data,
      );
      assertEquals(code, 0, output.stderr);
      assertEquals(output.stdout, ".gitignore\nedit\noriginal\nuncommitted");
    }));

  it("stops with sync guidance instead of running in the root for an empty folder", () =>
    withCheckout(async (root, _remote, _cache, sync, sandbox) => {
      const cwd = join(root, "empty");
      await mkdir(cwd);
      await writeFile(join(root, "tracked.txt"), "root");
      const output = { stdout: "", stderr: "" };
      const code = await runRemoteCommand(
        commandStream(sandbox),
        { root, cwd, remote: await sync() },
        ["pwd"],
        (channel, data) => output[channel] += data,
      );
      assertEquals(code, 1);
      assertEquals(output.stdout, "");
      assert(output.stderr.includes("synced file"));
    }));

  it("removes deleted and newly ignored inputs after losing the cache", () =>
    withCheckout(async (root, remote, cache, sync) => {
      await writeFile(join(root, "gone"), "old");
      await writeFile(join(root, "secret"), "old");
      const folder = join(remote, await sync());
      await writeFile(join(folder, "remote-only"), "keep");
      await remove(cache, { recursive: true });
      await remove(join(root, "gone"));
      await writeFile(join(root, ".gitignore"), "secret\n");
      await sync();
      assert(!await exists(join(folder, "gone")));
      assert(!await exists(join(folder, "secret")));
      assertEquals(await readFile(join(folder, "remote-only"), "utf8"), "keep");
    }));

  it("recovers both old and newly written paths after a partial apply", () =>
    withCheckout(async (root, remote, _cache, sync) => {
      await writeFile(join(root, "old"), "old");
      const folder = join(remote, await sync());
      await writeFile(join(root, "added"), "partial");
      await mkdir(join(root, "z"));
      await writeFile(join(root, "z/file"), "last");
      await symlink(".", join(folder, "z"));
      await assertRejects(sync, Error, "Linked directory");
      assertEquals(await readFile(join(folder, "added"), "utf8"), "partial");
      await remove(join(folder, "z"));
      await remove(join(root, "old"));
      await remove(join(root, "added"));
      await sync();
      assert(!await exists(join(folder, "old")));
      assert(!await exists(join(folder, "added")));
      assertEquals(await readFile(join(folder, "z/file"), "utf8"), "last");
    }));

  it("replaces a tracked tree with a file and back again", () =>
    withCheckout(async (root, remote, _cache, sync) => {
      await mkdir(join(root, "lib/sub"), { recursive: true });
      await writeFile(join(root, "lib/sub/a"), "one");
      const git = await runCommand("git", { cwd: root, args: ["add", "lib"], capture: true });
      assert(git.success);
      const folder = join(remote, await sync());
      await remove(join(root, "lib"), { recursive: true });
      await writeFile(join(root, "lib"), "two");
      await sync();
      assertEquals(await readFile(join(folder, "lib"), "utf8"), "two");
      await remove(join(root, "lib"));
      await mkdir(join(root, "lib"));
      await writeFile(join(root, "lib/b"), "three");
      await sync();
      assertEquals(await readFile(join(folder, "lib/b"), "utf8"), "three");
    }));

  it("preserves remote-only files that block a directory replacement", () =>
    withCheckout(async (root, remote, _cache, sync) => {
      await mkdir(join(root, "lib"));
      await writeFile(join(root, "lib/a"), "one");
      const folder = join(remote, await sync());
      await writeFile(join(folder, "lib/build"), "keep");
      await remove(join(root, "lib"), { recursive: true });
      await writeFile(join(root, "lib"), "two");
      await assertRejects(sync, Error, "Move remote-only files");
      assertEquals(await readFile(join(folder, "lib/build"), "utf8"), "keep");
      await remove(join(folder, "lib/build"));
      await sync();
      assertEquals(await readFile(join(folder, "lib"), "utf8"), "two");
    }));

  for (const removed of ["lib/sub/deep/a", "lib/sub/deep"]) {
    it(`recovers a directory replacement interrupted after removing ${removed}`, () =>
      withCheckout(async (root, remote, _cache, sync) => {
        await mkdir(join(root, "lib/sub/deep"), { recursive: true });
        await writeFile(join(root, "lib/sub/deep/a"), "old");
        const folder = join(remote, await sync());
        await remove(join(root, "lib"), { recursive: true });
        await writeFile(join(root, "lib"), "replacement");

        await remove(join(dirname(folder), "revision"));
        await remove(join(folder, removed), { recursive: true });

        await sync();
        assertEquals(await readFile(join(folder, "lib"), "utf8"), "replacement");
      }));
  }

  it("recovers when a partial apply replaces one directory and another is blocked", () =>
    withCheckout(async (root, remote, _cache, sync) => {
      for (const dir of ["lib", "z"]) {
        await mkdir(join(root, dir));
        await writeFile(join(root, dir, "a"), "old");
      }
      const folder = join(remote, await sync());
      await writeFile(join(folder, "z/build"), "keep");
      for (const dir of ["lib", "z"]) {
        await remove(join(root, dir), { recursive: true });
        await writeFile(join(root, dir), "replacement");
      }
      await assertRejects(sync, Error, "Move remote-only files");
      assertEquals(await readFile(join(folder, "lib"), "utf8"), "replacement");
      assertEquals(await readFile(join(folder, "z/build"), "utf8"), "keep");
      await remove(join(folder, "z/build"));
      await sync();
      assertEquals(await readFile(join(folder, "lib"), "utf8"), "replacement");
      assertEquals(await readFile(join(folder, "z"), "utf8"), "replacement");
    }));

  it("reconciles an overlapping sync whose delta was calculated before another apply", () =>
    withCheckout(async (root, remote, _cache, sync, sandbox) => {
      const folder = join(remote, await sync());

      const firstApply = Promise.withResolvers<void>();
      const secondApply = Promise.withResolvers<void>();
      const run = sandbox.runCommand;
      let applies = 0;
      sandbox.runCommand = async (command) => {
        if (!command.includes("node ")) return run(command);
        if (++applies === 1) {
          firstApply.resolve();
          await secondApply.promise;
        } else if (applies === 2) {
          secondApply.resolve();
          await first;
        }
        return run(command);
      };
      await writeFile(join(root, "first"), "old");
      const first = sync();
      await Promise.race([firstApply.promise, first]);
      try {
        await remove(join(root, "first"));
        await writeFile(join(root, "second"), "new");
        await sync();
        assert(!await exists(join(folder, "first")));
        assertEquals(await readFile(join(folder, "second"), "utf8"), "new");
        sandbox.uploads = 0;
        await sync();
        assertEquals(sandbox.uploads, 0);
      } finally {
        secondApply.resolve();
        await first;
      }
    }));

  it("copies only Git inputs to a separate checkout and commits the manifest after success", async () => {
    const temp = await makeTempDir({ prefix: "sandbox-sync-" });
    try {
      const root = join(await realpath(temp), "local");
      const remote = join(temp, "remote");
      await mkdir(join(root, "nested"), { recursive: true });
      await mkdir(remote);
      const git = async (...args: string[]) => {
        const result = await runCommand("git", { cwd: root, args, capture: true });
        assert(result.success, result.stderr);
      };
      await git("init", "--quiet");
      await writeFile(join(root, "changed.txt"), "staged");
      await writeFile(join(root, ".env"), "excluded");
      await git("add", "changed.txt", ".env");
      await writeFile(join(root, "changed.txt"), "uncommitted");
      await writeFile(join(root, ".gitignore"), ".env\nignored\n");
      await writeFile(join(root, "ignored"), "excluded");
      await symlink(".env", join(root, "alias"));
      const binary = new Uint8Array(1_100_000).fill(255);
      await writeFile(join(root, "nested/a 'file"), binary, { mode: 0o755 });
      assertEquals(await repositoryRoot(join(root, "nested")), root);
      const sandbox = fixture(remote);
      const sync = () => syncCheckout(sandbox, root, join(temp, "cache"), "target");
      const folder = join(remote, await sync());
      assertEquals(await readFile(join(folder, "changed.txt"), "utf8"), "uncommitted");
      assertEquals(new Uint8Array(await readFile(join(folder, "nested/a 'file"))), binary);
      for (const path of [".env", "ignored", "alias", ".git"]) {
        assert(!await exists(join(folder, path)));
      }
      assert(sandbox.uploads > 0);
      sandbox.uploads = 0;
      await sync();
      assertEquals(sandbox.uploads, 0);
      await writeFile(join(root, "changed.txt"), "edited");
      await remove(join(root, "nested/a 'file"));
      const run = sandbox.runCommand;
      sandbox.runCommand = async (command) =>
        command.includes("node ")
          ? { stdout: "", stderr: "write failed", exitCode: 1 }
          : run(command);
      await assertRejects(sync, Error, "write failed");
      sandbox.runCommand = run;
      await sync();
      assertEquals(await readFile(join(folder, "changed.txt"), "utf8"), "edited");
      assert(!await exists(join(folder, "nested/a 'file")));
    } finally {
      await remove(temp, { recursive: true });
    }
  });
});
