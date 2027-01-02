import { gzipSync } from "node:zlib";
import { Buffer } from "node:buffer";
import type { Sandbox } from "veryfront/sandbox";
import { quote, sandboxError } from "./command.ts";

// The files API accepts UTF-8 strings up to 1 MiB. Pack small updates together
// and split large files, keeping even incompressible data below that limit.
const PART_BYTES = 384 * 1024;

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
const [prefix, count, revision, kind] = process.argv.slice(1);
function part(i) {
  const bytes = Buffer.from(fs.readFileSync(prefix + i, "utf8"), "base64");
  return JSON.parse(gunzipSync(bytes));
}
function save(name, value) {
  fs.writeFileSync(prefix + "tmp", value, {flag:"wx"});
  fs.renameSync(prefix + "tmp", name);
}
function checkedFile(path) {
  if (path.split("/").some(p => !p || p === "." || p === "..")) throw Error("Invalid Git path");
  const file = "repo/" + path;
  for (let dir = dirname(file); dir !== "."; dir = dirname(dir)) {
    if (fs.lstatSync(dir, {throwIfNoEntry:false})?.isSymbolicLink()) throw Error("Linked directory");
  }
  return file;
}
function removeInput(path) {
  const file = checkedFile(path);
  const stat = fs.lstatSync(file, {throwIfNoEntry:false});
  if (!stat || stat.isDirectory()) return;
  fs.unlinkSync(file);
  for (let dir = dirname(file); dir !== "repo"; dir = dirname(dir)) {
    try { fs.rmdirSync(dir); }
    catch (error) {
      if (error.code === "ENOTEMPTY") break;
      throw error;
    }
  }
}

function apply() {
  const previous = new Set(fs.existsSync("paths") ? JSON.parse(fs.readFileSync("paths","utf8")) : []);
  const next = new Set(kind === "full" ? [] : previous);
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
    fs.unlinkSync(prefix + i);
  }
  save("paths", JSON.stringify([...next]));
  save("revision", revision);
}
try {
  apply();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
`;

export async function uploadChanges(
  sandbox: Pick<Sandbox, "writeFiles" | "runCommand">,
  folder: string,
  revision: string,
  removed: string[] | undefined,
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

  for await (const update of updates(removed ?? [], changed, read)) {
    const record = JSON.stringify(update);
    const length = Buffer.byteLength(record);
    if (size && size + length > 600_000) await flush();
    records.push(record);
    size += length;
  }
  if (size) await flush();
  const result = await sandbox.runCommand(
    `mkdir -p ${folder} && cd ${folder} && node -e ${quote(APPLY)} ${prefix} ${count} ${revision} ${
      removed ? "delta" : "full"
    }`,
  );
  if (result.exitCode !== 0) {
    throw sandboxError("Sandbox file sync failed. " + result.stderr);
  }
}
