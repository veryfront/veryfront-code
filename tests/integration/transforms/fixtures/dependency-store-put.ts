// Writes one value to one key of a store directory and prints what is stored.
import { createDiskDependencyBackend } from "#veryfront/transforms/dependency-store/disk-backend.ts";

const [directory, key, value] = Deno.args;
if (!directory || !key || !value) throw new Error("usage: <directory> <key> <value>");
console.log(await createDiskDependencyBackend(directory).putIfAbsent(key, value));
