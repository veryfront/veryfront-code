import "#veryfront/schemas/_test-setup.ts";

import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VERSION } from "#cli/utils";
import { firstPartyVersions } from "veryfront/internal/extensions/first-party-import";
import { join } from "veryfront/internal/platform/path";

import { createDenoConfig } from "./deno-config-generator.ts";

describe("deno-config-generator", () => {
  describe("createDenoConfig", () => {
    it("writes deno.json with nodeModulesDir: 'auto'", async () => {
      const tmpDir = await Deno.makeTempDir();
      try {
        await createDenoConfig(tmpDir);
        const raw = await Deno.readTextFile(join(tmpDir, "deno.json"));
        const parsed = JSON.parse(raw);
        assertEquals(parsed.nodeModulesDir, "auto");
      } finally {
        await Deno.remove(tmpDir, { recursive: true });
      }
    });

    it("writes standard developer tasks with the starter npm range", async () => {
      const tmpDir = await Deno.makeTempDir();
      try {
        await createDenoConfig(tmpDir);
        const parsed = JSON.parse(
          await Deno.readTextFile(join(tmpDir, "deno.json")),
        );
        const range = firstPartyVersions(VERSION).starter;
        assertEquals(parsed.tasks.dev, `deno run -A npm:veryfront@${range} dev`);
        assertEquals(parsed.tasks.build, `deno run -A npm:veryfront@${range} build`);
        assertEquals(
          parsed.tasks.start,
          `deno run -A npm:veryfront@${range} serve`,
        );
        assertEquals(parsed.tasks.eval, `deno run -A npm:veryfront@${range} eval`);
        assertEquals(parsed.tasks.preview, undefined);
      } finally {
        await Deno.remove(tmpDir, { recursive: true });
      }
    });

    it("does not use @latest or the Node-based local npm bin wrapper", async () => {
      const tmpDir = await Deno.makeTempDir();
      try {
        await createDenoConfig(tmpDir);
        const parsed = JSON.parse(
          await Deno.readTextFile(join(tmpDir, "deno.json")),
        );
        for (const task of Object.values(parsed.tasks)) {
          assertEquals(String(task).includes("@latest"), false);
          assertEquals(String(task).startsWith("veryfront "), false);
        }
      } finally {
        await Deno.remove(tmpDir, { recursive: true });
      }
    });

    it("writes valid JSON terminated by a newline", async () => {
      const tmpDir = await Deno.makeTempDir();
      try {
        await createDenoConfig(tmpDir);
        const raw = await Deno.readTextFile(join(tmpDir, "deno.json"));
        assertEquals(raw.endsWith("\n"), true);
        JSON.parse(raw); // throws if invalid
      } finally {
        await Deno.remove(tmpDir, { recursive: true });
      }
    });

    it("throws if deno.json already exists", async () => {
      const tmpDir = await Deno.makeTempDir();
      try {
        await Deno.writeTextFile(join(tmpDir, "deno.json"), "{}");
        await assertRejects(
          () => createDenoConfig(tmpDir),
          Error,
          "Refusing to overwrite existing deno.json",
        );
      } finally {
        await Deno.remove(tmpDir, { recursive: true });
      }
    });

    it("overwrites deno.json only when explicitly allowed", async () => {
      const tmpDir = await Deno.makeTempDir();
      try {
        const target = join(tmpDir, "deno.json");
        await Deno.writeTextFile(target, '{"keep":"old"}\n');

        await createDenoConfig(tmpDir, undefined, { overwrite: true });

        const parsed = JSON.parse(await Deno.readTextFile(target));
        assertEquals(parsed.keep, undefined);
        assertEquals(parsed.nodeModulesDir, "auto");
      } finally {
        await Deno.remove(tmpDir, { recursive: true });
      }
    });
  });
});
