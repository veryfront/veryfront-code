import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  getNumberConfig,
  getPositiveIntConfig,
  getStringConfig,
  readOwnRecordProperty,
} from "./own-config.ts";

describe("run configuration", () => {
  it("ignores inherited values and getters without executing project code", () => {
    const config = Object.assign(Object.create({ target: "other", limit: 99 }), {
      name: "import",
      max: "12",
    });
    Object.defineProperty(config, "alias", {
      get() {
        throw new Error("unexpected read");
      },
    });
    assertEquals(getStringConfig(config, ["target", "alias", "name"]), "import");
    assertEquals(getNumberConfig(config, ["limit", "alias", "max"]), 12);
    assertEquals(readOwnRecordProperty(config, "target"), undefined);
    assertEquals(readOwnRecordProperty(["item"], "0"), undefined);
  });

  it("ignores non-finite or blank values and only accepts positive whole limits after truncation", () => {
    const config = { bad: Infinity, blank: "  ", count: 3.7, small: 0.9 };
    assertEquals(getPositiveIntConfig(config, ["bad", "blank", "count"]), 3);
    assertEquals(getPositiveIntConfig(config, ["small"]), undefined);
    assertEquals(getNumberConfig({ limit: 0 }, ["limit"]), 0);
  });
});
