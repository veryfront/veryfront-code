import { gzipSync } from "node:zlib";
import { Buffer } from "node:buffer";
import type { Sandbox } from "veryfront/sandbox";
import { quote } from "./command.ts";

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
const [prefix, count, revision] = process.argv.slice(1);
fs.rmSync("revision", {force:true});
fs.mkdirSync("repo", {recursive:true});
for (let i = 0; i < Number(count); i++) {
  const part = prefix + i;
  const bytes = Buffer.from(fs.readFileSync(part, "utf8"), "base64");
  for (const {path, data, mode, append} of JSON.parse(gunzipSync(bytes))) {
    if (path.split("/").some(p => !p || p === "." || p === "..")) throw Error("Invalid Git path");
    const file = "repo/" + path;
    for (let dir = dirname(file); dir !== "."; dir = dirname(dir)) {
      if (fs.lstatSync(dir, {throwIfNoEntry:false})?.isSymbolicLink()) throw Error("Linked directory");
    }
    if (!append) fs.rmSync(file, {force:true});
    if (data === undefined) continue;
    fs.mkdirSync(dirname(file), {recursive:true});
    fs.writeFileSync(file, Buffer.from(data, "base64"), {mode, flag:append ? "a" : "wx"});
  }
  fs.unlinkSync(part);
}
fs.writeFileSync("revision", revision);
`;

export async function uploadChanges(
  sandbox: Pick<Sandbox, "writeFiles" | "runCommand">,
  folder: string,
  revision: string,
  removed: string[],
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

  for await (const update of updates(removed, changed, read)) {
    const record = JSON.stringify(update);
    const length = Buffer.byteLength(record);
    if (size && size + length > 600_000) await flush();
    records.push(record);
    size += length;
  }
  if (size) await flush();
  const result = await sandbox.runCommand(
    `mkdir -p ${folder} && cd ${folder} && node -e ${quote(APPLY)} ${prefix} ${count} ${revision}`,
  );
  if (result.exitCode !== 0) {
    throw new Error("Sandbox file sync failed. " + result.stderr);
  }
}
