import { makeTempDir } from "#veryfront/testing/deno-compat";
import nativeFs from "node:fs/promises";
import "#veryfront/schemas/_test-setup.ts";
import { stub } from "#std/testing/mock";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  createTestEnvironmentConfig,
  type EnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { getTokenLocation, readToken, saveToken } from "../../../../cli/auth/token-store.ts";

describe("Token persistence", () => {
  const testToken = "test-token-12345";
  let directory = "";
  let testEnv: EnvironmentConfig;
  beforeEach(async () => {
    directory = await makeTempDir();
    testEnv = createTestEnvironmentConfig({ xdgConfigHome: directory, homeDir: directory });
  });
  afterEach(async () => {
    await Deno.remove(directory, { recursive: true });
  });
  it("uses the configured creation modes and replacement sequence", async () => {
    const writes: Array<
      { path: string; mode: number | undefined; flag: string | undefined }
    > = [];
    const write = nativeFs.writeFile;
    const mkdir = nativeFs.mkdir;
    const directoryModes: Array<number | undefined> = [];
    using _mkdir = stub(nativeFs, "mkdir", async (path, options) => {
      if (String(path).startsWith(`${directory}/`)) {
        directoryModes.push(Number((options as { mode?: number })?.mode));
      }
      return await mkdir(path, options);
    });
    const rename = nativeFs.rename;
    const replacements: string[] = [];
    using _write = stub(nativeFs, "writeFile", async (path, data, options) => {
      if (String(path).startsWith(`${directory}/`)) {
        writes.push({
          path: String(path),
          mode: Number((options as { mode?: number })?.mode),
          flag: (options as { flag?: string })?.flag,
        });
      }
      return await write(path, data, options);
    });
    using _rename = stub(nativeFs, "rename", async (from, to) => {
      if (String(to).startsWith(`${directory}/`)) {
        replacements.push(String(to));
        assertEquals((await nativeFs.stat(from)).mode! & 0o777, 0o600);
      }
      return await rename(from, to);
    });
    await saveToken(testToken, testEnv);
    const path = getTokenLocation(testEnv);
    assertEquals(directoryModes, [0o700]);
    assertEquals(new Set(writes.map((entry) => entry.path)).size, 2);
    for (const entry of writes) {
      assertEquals(entry.mode, 0o600);
      assertEquals(entry.flag, "wx");
      assertEquals(entry.path === path, false);
    }
    assertEquals(replacements, [path, path.replace(/token$/, "token-api.json")]);
    assertEquals((await Deno.stat(path.replace(/\/token$/, ""))).mode! & 0o777, 0o700);
  });

  it("keeps the previous value and clears temporary files after a replacement failure", async () => {
    await saveToken("previous", testEnv);
    const path = getTokenLocation(testEnv);
    const nativeRename = nativeFs.rename;
    using _rename = stub(
      nativeFs,
      "rename",
      (from, to) =>
        String(to).startsWith(`${directory}/`)
          ? Promise.reject(new Error("replacement failed"))
          : nativeRename(from, to),
    );
    await assertRejects(() => saveToken("next", testEnv), Error, "replacement failed");
    assertEquals(await readToken(testEnv), "previous");
    const entries = [];
    for await (const entry of Deno.readDir(path.replace(/\/token$/, ""))) {
      entries.push(entry.name);
    }
    assertEquals(entries.toSorted(), ["token", "token-api.json"]);
  });

  it("clears an incomplete temporary write", async () => {
    await saveToken("previous", testEnv);
    const write = nativeFs.writeFile;
    using _write = stub(nativeFs, "writeFile", async (path, data, options) => {
      await write(path, data, options);
      if (String(path).startsWith(`${directory}/`)) throw new Error("write failed");
    });
    await assertRejects(() => saveToken("next", testEnv), Error, "write failed");
    assertEquals(await readToken(testEnv), "previous");
    const entries = [];
    const tokenDirectory = getTokenLocation(testEnv).replace(/\/token$/, "");
    for await (const entry of Deno.readDir(tokenDirectory)) entries.push(entry.name);
    assertEquals(entries.toSorted(), ["token", "token-api.json"]);
  });
});
