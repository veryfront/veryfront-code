/**
 * A check of a large file must use the settings that its transform uses.
 *
 * @module tests/integration/extensions/ext-bundler-esbuild/source-check-settings.test
 */

import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { Buffer } from "node:buffer";
import type { ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { ESBUILD_VERSION } from "#veryfront/platform/compat/esbuild-shared.ts";
import {
  compileArguments,
  UNCHECKED_SETTINGS,
} from "../../../../extensions/ext-bundler-esbuild/src/source-check.ts";

/** A value for every setting that a check passes on. */
const SETTINGS: Record<string, unknown> = {
  define: { DEBUG: "false", "process.env.NODE_ENV": '"production"' },
  drop: ["console", "debugger"],
  dropLabels: ["DEV", "TEST"],
  format: "iife",
  globalName: "app.main",
  ignoreAnnotations: true,
  jsx: "automatic",
  jsxDev: true,
  jsxFactory: "h",
  jsxFragment: "Fragment",
  jsxImportSource: "preact",
  jsxSideEffects: true,
  keepNames: true,
  loader: "tsx",
  mangleProps: /_$/i,
  mangleQuoted: true,
  minify: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  minifyWhitespace: true,
  platform: "node",
  pure: ["log", "trace"],
  reserveProps: /^__/,
  supported: { "top-level-await": true, bigint: false },
  target: ["es2020", "chrome100"],
  treeShaking: true,
  tsconfigRaw: { compilerOptions: { target: "es2022" } },
};

describe("settings of a source check", () => {
  // Record what esbuild sends to its own process.
  const childProcess = createRequire(import.meta.url)("node:child_process") as {
    // deno-lint-ignore no-explicit-any
    spawn: (...args: any[]) => ChildProcess;
  };
  const { spawn } = childProcess;
  const sent: Uint8Array[] = [];
  childProcess.spawn = (...args) => {
    const child = spawn(...args);
    const write = child.stdin!.write.bind(child.stdin) as (bytes: Uint8Array) => boolean;
    child.stdin!.write = ((bytes: Uint8Array) => {
      sent.push(Uint8Array.from(bytes));
      return write(bytes);
    }) as NonNullable<ChildProcess["stdin"]>["write"];
    return child;
  };
  // deno-lint-ignore no-explicit-any
  const loading: Promise<any> = import(`npm:esbuild@${ESBUILD_VERSION}`);

  afterAll(async () => {
    childProcess.spawn = spawn;
    await (await loading).stop();
  });

  /** The options in what esbuild sent. The length of a text comes before it. */
  function readSentOptions(): string[] {
    const bytes = Buffer.concat(sent);
    const found: string[] = [];
    for (let at = bytes.indexOf("--"); at !== -1; at = bytes.indexOf("--", at + 1)) {
      const length = at >= 4 ? bytes.readUInt32LE(at - 4) : 0;
      if (length > 2 && length < 200) found.push(bytes.toString("utf8", at, at + length));
    }
    return found;
  }

  it("covers every setting of a transform", async () => {
    const esbuild = await loading;
    const known = new Set<string>();
    const options = new Proxy({}, {
      get(_target, key) {
        known.add(String(key));
        return undefined;
      },
    });
    await esbuild.transform("", options);
    // `checkSource` passes on what `logOverride` makes an error.
    const covered = [...Object.keys(SETTINGS), ...UNCHECKED_SETTINGS, "logOverride"];
    assertEquals([...known].sort(), covered.sort());
  });

  it("passes settings on as a transform does", async () => {
    const esbuild = await loading;
    sent.length = 0;
    await esbuild.transform("", { ...SETTINGS, logLevel: "silent" });
    const own = /^--(?:color|log-level|log-limit)=/;
    const expected = readSentOptions().filter((option) => !own.test(option));
    assertEquals(compileArguments(SETTINGS).sort(), expected.sort());
  });
});
