import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, getEnv, setEnv } from "./process/env.ts";
import { getTimeScale, scaleDuration } from "./time-scale.ts";

describe("cross-runtime time scaling", () => {
  it("defaults invalid scales and rounds with a minimum duration", () => {
    const key = "VF_TEST_TIME_SCALE";
    const original = getEnv(key);
    try {
      deleteEnv(key);
      assertEquals(getTimeScale(), 1);
      for (const value of ["", "0", "-1", "NaN", "Infinity", "text"]) {
        setEnv(key, value);
        assertEquals(getTimeScale(), 1);
      }
      setEnv(key, "0.5");
      assertEquals(getTimeScale(), 0.5);
      assertEquals(scaleDuration(5), 3);
      assertEquals(scaleDuration(0), 1);
      assertEquals(scaleDuration(2, 10), 10);
      setEnv(key, "2");
      assertEquals(scaleDuration(5), 10);
    } finally {
      if (original === undefined) deleteEnv(key);
      else setEnv(key, original);
    }
  });
});
