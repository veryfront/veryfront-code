import { stderr } from "node:process";
import { createHash } from "node:crypto";
import { runCommand } from "#cli/process-command";
import { env } from "#cli/process-env";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileSystem, isNotFoundError } from "veryfront/fs";
import type { Sandbox } from "veryfront/sandbox";
import { sandboxError } from "./command.ts";
import { uploadChanges } from "./upload.ts";

function hash(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function checkoutFolder(root: string): string {
  return ".veryfront-run/" + hash(root);
}

export function selectFiles(listed: string, ignored: string): string[] {
  const excluded = new Set(ignored.split("\0"));
  return [...new Set(listed.split("\0"))].filter((path) =>
    path && !path.endsWith("/") && !excluded.has(path)
  );
}

type Manifest = Map<string, string>;

export function planChanges(before: Manifest, after: Manifest) {
  return {
    changed: [...after.keys()].filter((path) => before.get(path) !== after.get(path)),
    removed: [...before.keys()].filter((path) => !after.has(path)),
  };
}

async function git(cwd: string, ...args: string[]) {
  const environment = env();
  for (const key of Object.keys(environment)) {
    if (key.startsWith("GIT_")) delete environment[key];
  }
  const result = await runCommand("git", {
    args,
    cwd,
    capture: true,
    clearEnv: true,
    env: environment,
    timeoutMs: 30_000,
  });
  if (!result.success || result.outputTruncated || !result.stdout && args[0] === "rev-parse") {
    throw sandboxError(
      "Cannot list the checkout. Run this command in a Git repository with Git installed.",
    );
  }
  return result.stdout ?? "";
}

export async function repositoryRoot(cwd: string) {
  return await realpath((await git(cwd, "rev-parse", "--show-toplevel")).replace(/\r?\n$/, ""));
}

const { readFileSnapshotWithinLimit } = createFileSystem();

// An indexed file can be deleted or replaced by a link, including at a parent directory.
async function snapshot(root: string, path: string) {
  if (!readFileSnapshotWithinLimit) throw sandboxError("This runtime cannot read files safely.");
  const file = join(root, path);
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || await realpath(file) !== file) return null;
    const bytes = await readFileSnapshotWithinLimit(file, root, Math.max(1, stat.size));
    const mode = stat.mode & 0o111 ? 0o755 : 0o644;
    return { bytes, mode, digest: mode + ":" + hash(bytes) };
  } catch (error) {
    if (isNotFoundError(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw sandboxError("Could not read a Git file. Check your checkout and file permissions.");
  }
}

async function scan(root: string) {
  const paths = selectFiles(
    await git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"),
    await git(root, "ls-files", "-z", "--cached", "--ignored", "--exclude-standard"),
  );
  const manifest: Manifest = new Map();
  for (let i = 0; i < paths.length; i += 16) {
    const batch = paths.slice(i, i + 16);
    const files = await Promise.all(
      batch.map(async (path) => ({ path, digest: (await snapshot(root, path))?.digest })),
    );
    files.forEach(({ path, digest }) => {
      if (digest) manifest.set(path, digest);
    });
  }
  if (paths.length && !manifest.size) {
    stderr.write("Git listed files, but no regular files remain to sync.\n");
  }
  return manifest;
}

type Workspace = Pick<Sandbox, "runCommand" | "writeFiles">;

async function previousManifest(sandbox: Workspace, folder: string, cache: string) {
  let stored: string;
  try {
    stored = await readFile(cache, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw sandboxError("Cannot read the sandbox sync cache.");
  }

  // A sandbox can lose its ephemeral workspace without changing its ID.
  const revision = hash(stored);
  const check = await sandbox.runCommand(
    `test -d ${folder}/repo && test -f ${folder}/paths && cat ${folder}/revision`,
  );
  if (check.exitCode === 0 && check.stdout === revision) {
    return { manifest: new Map<string, string>(JSON.parse(stored)), revision };
  }
}

export async function syncCheckout(
  sandbox: Workspace,
  root: string,
  cacheDir: string,
  target: string,
) {
  const folder = checkoutFolder(root);
  const cache = join(cacheDir, hash(target + "\0" + root) + ".json");
  let current = await scan(root);
  let previous = await previousManifest(sandbox, folder, cache);
  while (true) {
    const { changed, removed } = planChanges(previous?.manifest ?? new Map(), current);
    if (previous && !changed.length && !removed.length) break;

    const stored = JSON.stringify([...current]);
    const applied = await uploadChanges(
      sandbox,
      folder,
      hash(stored),
      previous && { revision: previous.revision, removed },
      changed,
      async (path) => {
        const file = await snapshot(root, path);
        if (!file || current.get(path) !== file.digest) {
          throw sandboxError("Your checkout changed during upload. Run the command again.");
        }
        return file;
      },
    );
    if (!applied) {
      // A stale delta can recover once by reconciling against the remote journal.
      previous = undefined;
      current = await scan(root);
      continue;
    }
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const temp = cache + "." + crypto.randomUUID();
    await writeFile(temp, stored, { flag: "wx", mode: 0o600 });
    await rename(temp, cache);
    break;
  }
  return folder + "/repo";
}
