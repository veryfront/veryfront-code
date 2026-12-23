/**
 * Reduce an npm cache to third-party registry tarballs before CI saves it.
 *
 * npm trusts a cached packument it revalidates with a 304, and the registry
 * smoke runs package code while the cache is writable. A tarball is safe to
 * keep: npm checks it against the integrity in its packument, and packuments
 * are never kept, so that integrity always comes fresh from the registry.
 * Everything else is removed: packuments, first-party packages, release-asset
 * URLs, logs, links and content no kept entry points to.
 *
 * Dependency-free on purpose: CI runs it with `deno run --no-config`.
 */

const KEY_PREFIX = "make-fetch-happen:request-cache:";
const REGISTRY_TARBALL =
  /^https:\/\/registry\.npmjs\.org\/(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*\/-\/[\w.-]+\.tgz$/i;
const FIRST_PARTY = /^https:\/\/registry\.npmjs\.org\/(?:@veryfront\/|veryfront\/)/i;
const SHA512 = /^sha512-([A-Za-z0-9+/]{86}==)$/;

function isThirdPartyTarball(key: string): boolean {
  if (!key.startsWith(KEY_PREFIX)) return false;
  const url = key.slice(KEY_PREFIX.length);
  return REGISTRY_TARBALL.test(url) && !FIRST_PARTY.test(url);
}

/** A tarball entry to keep, or undefined when the entry must go. */
export function keptEntry(line: string): { key: string; content: string } | undefined {
  const tab = line.indexOf("\t");
  if (tab < 0) return undefined;
  let entry: unknown;
  try {
    entry = JSON.parse(line.slice(tab + 1));
  } catch {
    return undefined;
  }
  if (typeof entry !== "object" || entry === null) return undefined;
  const { key, integrity, metadata } = entry as {
    key?: unknown;
    integrity?: unknown;
    metadata?: { url?: unknown } | null;
  };
  if (typeof key !== "string" || !isThirdPartyTarball(key)) return undefined;
  const url = key.slice(KEY_PREFIX.length);
  if (metadata?.url !== undefined && metadata.url !== url) return undefined;
  const digest = typeof integrity === "string" ? SHA512.exec(integrity) : null;
  if (!digest) return undefined;
  const hex = toHex(Uint8Array.from(atob(digest[1]!), (char) => char.charCodeAt(0)));
  return { key, content: `content-v2/sha512/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex.slice(4)}` };
}

/**
 * Where cacache files the entries for a key. npm reads the bucket of the URL
 * it requests and does not check each entry's key, so an entry kept anywhere
 * else could answer a request for a packument.
 */
export async function bucketPath(key: string): Promise<string> {
  const hex = toHex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))),
  );
  return `index-v5/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex.slice(4)}`;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function* walk(dir: string): AsyncGenerator<{ path: string; info: Deno.FileInfo }> {
  for await (const entry of Deno.readDir(dir)) {
    const path = `${dir}/${entry.name}`;
    const info = await Deno.lstat(path);
    if (info.isDirectory) yield* walk(path);
    yield { path, info };
  }
}

async function removeEmptyDirs(dir: string): Promise<void> {
  for await (const { path, info } of walk(dir)) {
    if (!info.isDirectory) continue;
    const empty = (await Array.fromAsync(Deno.readDir(path))).length === 0;
    if (empty) await Deno.remove(path);
  }
}

export interface PruneResult {
  keptEntries: number;
  keptContent: number;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await Deno.lstat(path)).isDirectory;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

async function removeAllExcept(dir: string, keep: readonly string[]): Promise<void> {
  for await (const entry of Deno.readDir(dir)) {
    if (!keep.includes(entry.name)) await Deno.remove(`${dir}/${entry.name}`, { recursive: true });
  }
}

/** Links and special files are never npm's own output; nothing below follows one. */
async function removeSpecialFiles(dir: string): Promise<void> {
  for await (const { path, info } of walk(dir)) {
    if (!info.isFile && !info.isDirectory) await Deno.remove(path);
  }
}

/** Keeps the lines of one bucket that are tarball entries filed under their own key. */
async function pruneBucket(cacache: string, path: string, keep: Set<string>): Promise<number> {
  const bucket = path.slice(cacache.length + 1);
  const lines: string[] = [];
  for (const line of (await Deno.readTextFile(path)).split("\n")) {
    const entry = keptEntry(line);
    if (!entry || await bucketPath(entry.key) !== bucket) continue;
    keep.add(entry.content);
    lines.push(line);
  }
  if (lines.length === 0) await Deno.remove(path);
  else await Deno.writeTextFile(path, "\n" + lines.join("\n"));
  return lines.length;
}

async function pruneIndex(cacache: string, keep: Set<string>): Promise<number> {
  const index = `${cacache}/index-v5`;
  if (!(await isDirectory(index))) return 0;
  let kept = 0;
  for await (const { path, info } of walk(index)) {
    if (info.isFile) kept += await pruneBucket(cacache, path, keep);
  }
  return kept;
}

async function pruneContent(cacache: string, keep: Set<string>): Promise<number> {
  const content = `${cacache}/content-v2`;
  if (!(await isDirectory(content))) return 0;
  let kept = 0;
  for await (const { path, info } of walk(content)) {
    if (!info.isFile) continue;
    if (keep.has(path.slice(cacache.length + 1))) kept++;
    else await Deno.remove(path);
  }
  return kept;
}

export async function pruneNpmCache(cacheDir: string): Promise<PruneResult> {
  const cacache = `${cacheDir}/_cacache`;
  await removeAllExcept(cacheDir, ["_cacache"]);
  if (!(await isDirectory(cacache))) {
    await Deno.remove(cacache, { recursive: true }).catch(() => {});
    return { keptEntries: 0, keptContent: 0 };
  }
  await removeAllExcept(cacache, ["index-v5", "content-v2"]);
  await removeSpecialFiles(cacache);
  const keep = new Set<string>();
  const keptEntries = await pruneIndex(cacache, keep);
  const keptContent = await pruneContent(cacache, keep);
  await removeEmptyDirs(cacache);
  return { keptEntries, keptContent };
}

if (import.meta.main) {
  const [cacheDir] = Deno.args;
  if (!cacheDir) {
    console.error("usage: prune-npm-cache.ts <npm cache dir>");
    Deno.exit(2);
  }
  const { keptEntries, keptContent } = await pruneNpmCache(cacheDir);
  console.log(`npm cache pruned: kept ${keptEntries} tarball entries, ${keptContent} content files.`);
}
