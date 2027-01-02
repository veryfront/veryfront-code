import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { exists, makeTempDir, remove } from "#veryfront/testing/deno-compat.ts";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "veryfront/internal/platform/path";
import { runCommand } from "#cli/process-command";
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

describe("sandbox Git sync", () => {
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
