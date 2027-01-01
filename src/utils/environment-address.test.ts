import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isEnvironmentAddressLabel, parseEnvironmentAddressLabel } from "./environment-address.ts";

const LABEL = "vfe---0y3mdbdz8bvsyssyv792px9mp-0y3mdbdz8bvsyssyv792px9mq";

describe("environment address labels", () => {
  it("recovers both UUIDs, whatever the letter case", () => {
    const ids = {
      projectId: "10000000-1000-4000-8000-100000000001",
      environmentId: "10000000-1000-4000-8000-100000000002",
    };
    assertEquals(parseEnvironmentAddressLabel(LABEL), ids);
    assertEquals(parseEnvironmentAddressLabel(LABEL.toUpperCase()), ids);
  });

  it("keeps the leading zeros of an ID", () => {
    const zero = "0".repeat(25);
    assertEquals(parseEnvironmentAddressLabel(`vfe---${zero}-${zero}`), {
      projectId: "00000000-0000-0000-0000-000000000000",
      environmentId: "00000000-0000-0000-0000-000000000000",
    });
  });

  it("reserves malformed labels without reading IDs from them", () => {
    for (
      const label of [
        "vfe---",
        "vfe---my-project",
        LABEL.slice(0, -1),
        `${LABEL}0`,
        `${LABEL}-0`,
        LABEL.replace(/0y3/, "zzz"),
        LABEL.replace(/0y3(?=[^-]*$)/, "zzz"),
      ]
    ) {
      assertEquals(isEnvironmentAddressLabel(label), true, label);
      assertEquals(parseEnvironmentAddressLabel(label), null, label);
    }
  });

  it("does not reserve other labels", () => {
    for (
      const label of ["vfe", "vfe--feature", "vfe-app", "my-vfe---app", LABEL.replace("e", "p")]
    ) {
      assertEquals(isEnvironmentAddressLabel(label), false, label);
      assertEquals(parseEnvironmentAddressLabel(label), null, label);
    }
  });
});
