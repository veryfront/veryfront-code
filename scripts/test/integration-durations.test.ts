import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  parseIntegrationTimingLogs,
  validateTimingCoverage,
} from "./integration-durations.ts";

describe("integration timing refresh", () => {
  it("rejects partial refreshes before replacing the timing table", () => {
    assertThrows(() => validateTimingCoverage({ a: 1 }, ["a", "b", "c"]));
    assertThrows(() => validateTimingCoverage({}, []));
    validateTimingCoverage({ a: 1, b: 2, c: 3 }, ["a", "b", "c"]);
  });
  it("sums top-level parallel results without double-counting nested steps", () => {
    assertEquals(
      parseIntegrationTimingLogs([
        "2026-12-29T01:00:00Z ./tests/integration/a.test.ts => group ... child ... ok (1s)\n" +
        "2026-12-29T01:00:01Z ./tests/integration/a.test.ts => group ... ok (3m56s)\n" +
        "./tests/integration/b.test.ts => fast ... ok (500ms)\n" +
        "./tests/integration/a.test.ts => second ... ok (3s)\n" +
        "./tests/integration/a.test.ts => outer => nested ... ok (8s)",
      ]),
      { "tests/integration/a.test.ts": 239, "tests/integration/b.test.ts": 1 },
    );
  });

  it("handles serial groups, colors, ignored files and repeated measurements", () => {
    assertEquals(
      parseIntegrationTimingLogs([
        "running 1 test from ./cli/a.integration.test.ts\n" +
        "  nested ... ok (20s)\n" +
        "group ... \u001b[32mok\u001b[0m (1m)\n" +
        "second ... ok (250ms)\n" +
        "ok | 2 passed | 0 failed (1m)\n" +
        "unrelated ... ok (10m)\n" +
        "running 1 test from ./cli/ignored.integration.test.ts\n" +
        "group ... ignored (0ms)",
        "./cli/a.integration.test.ts => group ... ok (10s)",
      ]),
      {
        "cli/a.integration.test.ts": 60.3,
        "cli/ignored.integration.test.ts": 1,
      },
    );
  });
});
