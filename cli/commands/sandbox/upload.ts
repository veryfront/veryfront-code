import { gzipSync } from "node:zlib";
import { Buffer } from "node:buffer";
import type { Sandbox } from "veryfront/sandbox";
import { quote, sandboxError } from "./command.ts";

// The files API accepts UTF-8 strings up to 1 MiB. Pack small updates together
// and split large files, keeping even incompressible data below that limit.
const PART_BYTES = 384 * 1024;
const STALE_REVISION = 75;

// Keep the kernel lock on the descriptor across exec so a terminated apply releases it.
const WITH_LOCK = String.raw`
use Fcntl qw(O_CREAT O_WRONLY O_NOFOLLOW LOCK_EX F_SETFD);
sysopen(my $lock, "sync.lock", O_CREAT | O_WRONLY | O_NOFOLLOW, 0600) or die $!;
flock($lock, LOCK_EX) or die $!;
fcntl($lock, F_SETFD, 0) or die $!;
exec @ARGV or die $!;
`;

interface Update {
  path: string;
  data?: string;
  mode?: number;
  append?: boolean;
}

async function* updates(
  removed: string[],
  changed: string[],
  read: (path: string) => Promise<{ bytes: Uint8Array; mode: number }>,
): AsyncGenerator<Update> {
  for (const path of removed) yield { path };
  for (const path of changed) {
    const { bytes, mode } = await read(path);
    for (let i = 0; i === 0 || i < bytes.length; i += PART_BYTES) {
      const data = Buffer.from(bytes.subarray(i, i + PART_BYTES)).toString("base64");
      yield { path, data, mode, append: i > 0 };
    }
  }
}

// The sandbox image includes Node. File names and content travel as data,
// never as shell source. Reject links left by a previous remote command.
const APPLY = String.raw`
const fs = require("node:fs");
const { dirname } = require("node:path");
const { gunzipSync } = require("node:zlib");
const [prefix, count, revision, base] = process.argv.slice(1);
function part(i) {
  const bytes = Buffer.from(fs.readFileSync(prefix + i, "utf8"), "base64");
  return JSON.parse(gunzipSync(bytes));
}
function save(name, value) {
  fs.writeFileSync(prefix + "tmp", value, {flag:"wx"});
  fs.renameSync(prefix + "tmp", name);
}
function checkedFile(path, removing = false) {
  const parts = ["repo", ...path.split("/")];
  if (parts.some(p => !p || p === "." || p === "..")) throw Error("Invalid Git path");
  for (let i = 1; i < parts.length; i++) {
    const stat = fs.lstatSync(parts.slice(0, i).join("/"), {throwIfNoEntry:false});
    if (stat?.isSymbolicLink()) throw Error("Linked directory");
    if (!stat) break;
    if (!stat.isDirectory()) {
      if (removing) return;
      throw Error("Input parent is not a directory");
    }
  }
  return parts.join("/");
}
function removeInput(path) {
  const file = checkedFile(path, true);
  if (!file) return;
  const stat = fs.lstatSync(file, {throwIfNoEntry:false});
  if (stat?.isDirectory()) return;
  if (stat) fs.unlinkSync(file);
  // An interrupted apply can leave empty ancestors after the input is removed.
  for (let dir = dirname(file); dir !== "repo"; dir = dirname(dir)) {
    try { fs.rmdirSync(dir); }
    catch (error) {
      if (error.code === "ENOENT") continue;
      if (error.code === "ENOTEMPTY") break;
      throw error;
    }
  }
}

function apply() {
  const previous = new Set(fs.existsSync("paths") ? JSON.parse(fs.readFileSync("paths","utf8")) : []);
  const next = new Set(base === "full" ? [] : previous);
  for (let i = 0; i < Number(count); i++) {
    for (const {path, data} of part(i)) {
      if (data === undefined) next.delete(path);
      else next.add(path);
    }
  }

  // Until all writes succeed, recovery must account for both generations.
  fs.rmSync("revision", {force:true});
  save("paths", JSON.stringify([...new Set([...previous, ...next])]));
  fs.mkdirSync("repo", {recursive:true});
  for (const path of previous) if (!next.has(path)) removeInput(path);
  for (let i = 0; i < Number(count); i++) {
    for (const {path, data, mode, append} of part(i)) {
      if (data === undefined) continue;
      const file = checkedFile(path);
      if (!append) {
        const stat = fs.lstatSync(file, {throwIfNoEntry:false});
        if (stat?.isDirectory()) {
          if (fs.readdirSync(file).length) throw Error("Move remote-only files before replacing " + path);
          fs.rmdirSync(file);
        } else if (stat) fs.unlinkSync(file);
        fs.mkdirSync(dirname(file), {recursive:true});
      }
      fs.writeFileSync(file, Buffer.from(data, "base64"), {mode, flag:append ? "a" : "wx"});
    }
  }
  save("paths", JSON.stringify([...next]));
  save("revision", revision);
}
try {
  if (base !== "full" && (!fs.existsSync("revision") || !fs.existsSync("paths") ||
      !fs.lstatSync("repo", {throwIfNoEntry:false})?.isDirectory() ||
      fs.readFileSync("revision", "utf8") !== base)) {
    process.exitCode = ${STALE_REVISION};
  } else {
    apply();
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  for (let i = 0; i < Number(count); i++) fs.rmSync(prefix + i, {force:true});
  fs.rmSync(prefix + "tmp", {force:true});
}
`;

export async function uploadChanges(
  sandbox: Pick<Sandbox, "writeFiles" | "runCommand">,
  folder: string,
  revision: string,
  delta: { revision: string; removed: string[] } | undefined,
  changed: string[],
  read: (path: string) => Promise<{ bytes: Uint8Array; mode: number }>,
) {
  const prefix = "delta-" + crypto.randomUUID() + "-";
  let count = 0;
  let records: string[] = [];
  let size = 0;
  async function flush() {
    const content = gzipSync("[" + records.join(",") + "]").toString("base64");
    await sandbox.writeFiles([{ path: folder + "/" + prefix + count++, content }]);
    records = [];
    size = 0;
  }

  for await (const update of updates(delta?.removed ?? [], changed, read)) {
    const record = JSON.stringify(update);
    const length = Buffer.byteLength(record);
    if (size && size + length > 600_000) await flush();
    records.push(record);
    size += length;
  }
  if (size) await flush();
  const result = await sandbox.runCommand(
    `mkdir -p ${folder} && cd ${folder} && perl -e ${quote(WITH_LOCK)} -- node -e ${
      quote(APPLY)
    } ${prefix} ${count} ${revision} ${delta?.revision ?? "full"}`,
  );
  if (delta && result.exitCode === STALE_REVISION) return false;
  if (result.exitCode !== 0) {
    throw sandboxError("Sandbox file sync failed. " + result.stderr);
  }
  return true;
}
