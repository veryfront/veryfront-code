import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { bucketPath, keptEntry, pruneNpmCache } from "../../../scripts/ci/prune-npm-cache.ts";

const PREFIX = "make-fetch-happen:request-cache:";
const IS_NUMBER = "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz";

async function sha512(data: string): Promise<{ integrity: string; hex: string }> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-512", new TextEncoder().encode(data)),
  );
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { integrity: `sha512-${btoa(String.fromCharCode(...bytes))}`, hex };
}

/**
 * Writes one entry in cacache's on-disk layout and returns its content path.
 * The bucket is the key's own unless `bucketKey` files it under another key.
 */
async function addEntry(
  cache: string,
  url: string,
  body: string,
  options: { bucketKey?: string; metadataUrl?: string } = {},
): Promise<string> {
  const { integrity, hex } = await sha512(body);
  const content = `${cache}/_cacache/content-v2/sha512/${hex.slice(0, 2)}/${hex.slice(2, 4)}`;
  await Deno.mkdir(content, { recursive: true });
  await Deno.writeTextFile(`${content}/${hex.slice(4)}`, body);
  const bucketKey = options.bucketKey ?? PREFIX + url;
  const bucket = `${cache}/_cacache/${await bucketPath(bucketKey)}`;
  await Deno.mkdir(bucket.slice(0, bucket.lastIndexOf("/")), { recursive: true });
  const line = JSON.stringify({
    key: `${PREFIX}${url}`,
    integrity,
    time: 1,
    size: body.length,
    metadata: { url: options.metadataUrl ?? url },
  });
  await Deno.writeTextFile(bucket, `\nabc\t${line}`, { append: true });
  return `${content}/${hex.slice(4)}`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch {
    return false;
  }
}

describe("prune-npm-cache", () => {
  it("files a key where cacache does", async () => {
    // Read from a real npm 10 cache.
    assertEquals(
      await bucketPath(`${PREFIX}${IS_NUMBER}`),
      "index-v5/28/af/3f5b8e1c4db46b2c24d0264a2bb8ab473f22a4f13707d911085e0a717fb7",
    );
  });

  it("keeps third-party registry tarballs and drops everything else", async () => {
    await withTempDir(async (cache) => {
      const kept = [
        await addEntry(cache, IS_NUMBER, "a"),
        await addEntry(cache, "https://registry.npmjs.org/@types/ms/-/ms-0.7.34.tgz", "b"),
      ];
      const packument = `${PREFIX}https://registry.npmjs.org/is-number`;
      const dropped = [
        // Packuments: npm trusts them on a 304, so they must come fresh.
        await addEntry(cache, "https://registry.npmjs.org/is-number", "c"),
        await addEntry(cache, "https://registry.npmjs.org/@types%2fms", "d"),
        // First-party packages, from npm or from release assets.
        await addEntry(
          cache,
          "https://registry.npmjs.org/veryfront/-/veryfront-1.0.0-rc.1.tgz",
          "e",
        ),
        await addEntry(
          cache,
          "https://registry.npmjs.org/@veryfront/ext-yaml/-/ext-yaml-1.0.0-rc.1.tgz",
          "f",
        ),
        await addEntry(
          cache,
          "https://github.com/veryfront/veryfront/releases/download/v1.0.0-rc.1/veryfront.tgz",
          "g",
        ),
        // A tarball entry planted where npm looks up the packument.
        await addEntry(cache, IS_NUMBER, "h", { bucketKey: packument }),
        // A tarball entry whose stored request is something else.
        await addEntry(cache, "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz", "i", {
          metadataUrl: "https://registry.npmjs.org/ms",
        }),
      ];
      // Content nothing points to, logs, npm state and a planted link.
      await Deno.writeTextFile(`${cache}/_cacache/content-v2/sha512/planted`, "x");
      await Deno.mkdir(`${cache}/_cacache/tmp`);
      await Deno.mkdir(`${cache}/_logs`);
      await Deno.writeTextFile(`${cache}/_logs/debug.log`, "log");
      await Deno.symlink("/etc/passwd", `${cache}/_cacache/index-v5/link`);

      assertEquals(await pruneNpmCache(cache), { keptEntries: 2, keptContent: 2 });

      for (const path of kept) assertEquals(await exists(path), true, path);
      for (const path of dropped) assertEquals(await exists(path), false, path);
      assertEquals([...Deno.readDirSync(cache)].map((entry) => entry.name), ["_cacache"]);
      assertEquals(
        [...Deno.readDirSync(`${cache}/_cacache`)].map((entry) => entry.name).sort(),
        ["content-v2", "index-v5"],
      );
      assertEquals(await exists(`${cache}/_cacache/content-v2/sha512/planted`), false);
      assertEquals(await exists(`${cache}/_cacache/index-v5/link`), false);
      assertEquals(await exists(`${cache}/_cacache/${await bucketPath(packument)}`), false);
      const bucket = await Deno.readTextFile(
        `${cache}/_cacache/${await bucketPath(PREFIX + IS_NUMBER)}`,
      );
      assertEquals(bucket.split("\n").filter(Boolean).length, 1);
    });
  });

  it("drops entries it cannot read as a sha512 tarball entry", async () => {
    const { integrity } = await sha512("a");
    const key = `${PREFIX}${IS_NUMBER}`;
    const line = (entry: unknown) => `abc\t${JSON.stringify(entry)}`;
    assertEquals(keptEntry(line({ key, integrity }))?.key, key);
    for (
      const bad of [
        "",
        "no tab",
        "abc\tnot json",
        line(null),
        line({ key: IS_NUMBER, integrity }),
        line({ key }),
        line({ key, integrity: integrity.replace("sha512", "sha1") }),
        line({ key, integrity: `${integrity} sha1-abc` }),
        line({ key, integrity, metadata: { url: "https://registry.npmjs.org/is-number" } }),
        line({
          key: `${PREFIX}http://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz`,
          integrity,
        }),
        line({ key: `${PREFIX}https://registry.npmjs.org.evil/x/-/x-1.tgz`, integrity }),
      ]
    ) {
      assertEquals(keptEntry(bad), undefined, bad);
    }
  });

  it("accepts a cache without npm content", async () => {
    await withTempDir(async (cache) => {
      await Deno.mkdir(`${cache}/_logs`);
      assertEquals(await pruneNpmCache(cache), { keptEntries: 0, keptContent: 0 });
      assertEquals([...Deno.readDirSync(cache)].length, 0);
    });
  });
});
