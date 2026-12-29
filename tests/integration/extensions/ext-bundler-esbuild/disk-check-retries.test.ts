/** Small disk-input fixtures for source-check retry admission. */
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import {
  runCheck,
  SourceCheckError,
} from "../../../../extensions/ext-bundler-esbuild/src/source-check.ts";

describe("disk check retries", () => {
  it("holds unchanged signaled disk input and admits edited input and changed arguments", async () => {
    const dir = await makeTempDir();
    const file = `${dir}/input.ts`;
    const launches = `${dir}/launches`;
    const fixture = `const fs = require("node:fs");
      fs.appendFileSync(${JSON.stringify(launches)}, "start\\n");
      const input = fs.readFileSync(process.argv.find(arg => arg.endsWith("input.ts")), "utf8");
      if (input === "first" && !process.argv.includes("--okay")) process.kill(process.pid, "SIGKILL");
      else process.stdout.write("done");`;
    const run = {
      command: ["node", "--eval", fixture, "--"],
      args: [file],
      file,
      size: 5,
      output: true,
    };
    try {
      await Deno.writeTextFile(file, "first");
      await assertRejects(() => runCheck(run), SourceCheckError, "Source check ended with");
      const held = await assertRejects(
        () => runCheck(run),
        SourceCheckError,
        "retry is cooling down",
      );
      assert(held instanceof SourceCheckError);
      assertEquals(held.errors[0]?.location, null);
      assertEquals((await Deno.readTextFile(launches)).trim().split("\n").length, 1);
      assertEquals(await runCheck({ ...run, args: [file, "--okay"] }), "done");
      await Deno.writeTextFile(file, "other");
      assertEquals(await runCheck(run), "done");
      assertEquals((await Deno.readTextFile(launches)).trim().split("\n").length, 3);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
  it("keeps disk diagnostics and missing-input errors on the compiler path", async () => {
    const dir = await makeTempDir();
    const file = `${dir}/input.ts`;
    const launches = `${dir}/launches`;
    const fixture = `const fs = require("node:fs");
      fs.appendFileSync(${JSON.stringify(launches)}, "start\\n");
      process.stderr.write("[ERROR] ordinary diagnostic\\n"); process.exit(1);`;
    const run = { command: ["node", "--eval", fixture, "--"], args: [file], file, size: 5 };
    try {
      await Deno.writeTextFile(file, "first");
      for (let attempt = 0; attempt < 2; attempt++) {
        await assertRejects(() => runCheck(run), SourceCheckError, "ordinary diagnostic");
      }
      await Deno.remove(file);
      await assertRejects(() => runCheck(run), SourceCheckError, "ordinary diagnostic");
      assertEquals((await Deno.readTextFile(launches)).trim().split("\n").length, 3);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});
