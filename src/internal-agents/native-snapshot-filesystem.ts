import { posix } from "node:path";
import type { DirEntry, FileInfo, FileSystemAdapter } from "#veryfront/platform/adapters/base.ts";
import type { createNativeRecoverySnapshotProvider } from "./native-recovery-snapshot-provider.ts";
import { encodePrivateText } from "#veryfront/security/private-text.ts";
import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";

import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

const snapshots = createPrivateWeakStore<FileSystemAdapter, true>();
/** Same-isolate source-policy brand; structural caller flags do not establish it. */
export function isNativeSnapshotFileSystem(fs: FileSystemAdapter): boolean {
  return snapshots.get(fs) === true;
}

const resolve = posix.resolve;
const freeze = Object.freeze;
const denied = () => new Error("Execution snapshot is read-only");

/** Execution-source reads only. Never install on the runtime's mutable tool target. */
export function createNativeSnapshotFileSystem(
  provider: ReturnType<typeof createNativeRecoverySnapshotProvider>,
  projectDir: string,
): FileSystemAdapter {
  const root = resolve(projectDir);
  const files = createPrivateMap<string, number>();
  const directories = createPrivateMap<string, DirEntry[]>();
  directories.set("", []);
  const ensureDirectory = (child: string) => {
    if (directories.has(child)) return;
    if (directories.size >= 10_001) throw new Error("Execution source directories exceed bound");
    directories.set(child, []);
  };
  const indexMember = (segments: string[]) => {
    let parent = "";
    for (let index = 0; index < segments.length; index++) {
      const name = segments[index];
      if (name === undefined) throw new Error("Invalid execution source member path");
      const child = parent ? `${parent}/${name}` : name;
      const entries = directories.get(parent);
      if (!entries) throw new Error("Invalid execution source directory");
      const file = index === segments.length - 1;
      const existing = entries.find((entry) => entry.name === name);
      if (existing && existing.isFile !== file) {
        throw new Error("Conflicting execution source member");
      }
      if (!existing) entries.push({ name, isFile: file, isDirectory: !file, isSymlink: false });
      if (!file) ensureDirectory(child);
      parent = child;
    }
  };
  for (const path of provider.paths) {
    const segments = path.split("/");
    if (
      segments.length > 64 || segments.some((part) => !part || part === "." || part === "..") ||
      path.includes("\\") || path.includes("\0") || path.startsWith("/")
    ) throw new Error("Invalid execution source member path");
    files.set(path, privateByteLength(encodePrivateText(provider.read(path))));
    indexMember(segments);
  }
  const relative = (path: string) => {
    const resolved = resolve(root, path);
    if (resolved !== root && !resolved.startsWith(`${root}/`)) {
      throw new Error("Source path outside snapshot");
    }
    return resolved === root ? "" : resolved.slice(root.length + 1);
  };
  const read = (path: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    return provider.read(relative(path));
  };
  const stat = async (path: string): Promise<FileInfo> => {
    const member = relative(path);
    const size = files.get(member);
    if (size !== undefined) {
      return { size, isFile: true, isDirectory: false, isSymlink: false, mtime: null };
    }
    if (directories.has(member)) {
      return { size: 0, isFile: false, isDirectory: true, isSymlink: false, mtime: null };
    }
    throw new Error("Source member not found");
  };
  const fs = freeze(
    {
      symlinkSemantics: "none",
      projectContextSemantics: "fixed",
      sourceSnapshotFreshnessOptionsVersion: 1,
      async readFile(path, options) {
        return read(path, options?.signal);
      },
      async readFileBytes(path) {
        return encodePrivateText(read(path));
      },
      async readFileBytesWithinLimit(path, limit) {
        if (!Number.isSafeInteger(limit) || limit < 0) {
          throw new RangeError(
            "Invalid source byte limit",
          );
        }
        const size = files.get(relative(path));
        if (size === undefined) throw new Error("Source member not found");
        if (size > limit) throw new RangeError("Execution source file exceeds bound");
        return encodePrivateText(read(path));
      },
      async exists(path) {
        const member = relative(path);
        return files.has(member) || directories.has(member);
      },
      async *readDir(path) {
        const entries = directories.get(relative(path));
        if (!entries) throw new Error("Source directory not found");
        for (const entry of entries) yield { ...entry };
      },
      stat,
      lstat: stat,
      async realPath(path) {
        await stat(path);
        return resolve(root, path);
      },
      async writeFile() {
        throw denied();
      },
      async mkdir() {
        throw denied();
      },
      async remove() {
        throw denied();
      },
      async makeTempDir() {
        throw denied();
      },
      watch() {
        throw denied();
      },
      async refreshSourceSnapshot() {},
      async ensureSourceSnapshotFresh() {},
      getSourceSnapshotVersion: () => 1,
      getSourceSnapshotFingerprint: () => provider.source.manifestHash,
      getSourceSnapshotIdentity: () => `execution_snapshot:${provider.source.executionSnapshotId}`,
    } satisfies FileSystemAdapter,
  );
  snapshots.set(fs, true);
  return fs;
}
