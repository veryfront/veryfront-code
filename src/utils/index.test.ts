import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import * as utils from "veryfront/internal/utils";

describe("veryfront/internal/utils export surface", () => {
  it("exposes shared environment boolean parsing", () => {
    assertEquals(typeof utils.isTruthyEnvValue, "function");
  });

  it("does not expose test-only logger reset helpers", () => {
    assertEquals("__resetLoggerConfigForTests" in utils, false);
    assertEquals("__resetLogRecordEmitterForTests" in utils, false);
    assertEquals("refreshLoggerConfig" in utils, false);
    assertEquals(
      Object.keys(utils).filter((key) => key.endsWith("ForTests")),
      [],
      "the veryfront/utils barrel must not export test-only helpers",
    );
  });
});
