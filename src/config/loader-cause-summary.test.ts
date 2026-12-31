import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { __summarizeConfigLoadCauseForTests } from "./loader.ts";
import {
  CONTROL_CHARACTERS,
  replaceMatchesWithCapturedExec,
  summarizeConfigLoadCause,
} from "./loader-cause-summary.ts";

describe("config load cause summary", () => {
  it("is the summary the loader re-exports", () => {
    assertEquals(__summarizeConfigLoadCauseForTests, summarizeConfigLoadCause);
  });

  it("keeps the first line and redacts machine paths and URLs", () => {
    assertEquals(
      summarizeConfigLoadCause(
        new Error("Cannot read /Users/alice/app/config.ts from https://example.com/x\nstack"),
      ),
      "Cannot read [path] from [url]",
    );
    assertEquals(
      summarizeConfigLoadCause(new Error('Missing "C:\\Users\\alice\\config.ts"')),
      'Missing "[path]"',
    );
  });

  it("strips CSI sequences before redacting the path they hide", () => {
    assertEquals(
      summarizeConfigLoadCause(new Error("\u001b[31mfailed at /home/bob/config.ts\u001b[0m")),
      "failed at [path]",
    );
  });

  it("bounds the summary and ignores errors without a message", () => {
    const summary = summarizeConfigLoadCause("x".repeat(500));
    assertEquals(summary?.length, 200);
    assertEquals(summary?.endsWith("…"), true);
    assertEquals(summarizeConfigLoadCause({ message: "not an error" }), undefined);
    assertEquals(summarizeConfigLoadCause(new Error(" \u0007 ")), undefined);
  });

  it("replaces every match of a global pattern", () => {
    assertEquals(
      replaceMatchesWithCapturedExec("a\u0000b\u0007c", CONTROL_CHARACTERS, "-"),
      "a-b-c",
    );
    assertEquals(CONTROL_CHARACTERS.lastIndex, 0);
  });
});
