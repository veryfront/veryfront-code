import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { cva } from "./cva.ts";

describe("cva", () => {
  const classes = cva("base", {
    variants: {
      size: { sm: "small", lg: "large" },
      tone: { info: "blue", warn: "orange", quiet: "grey" },
    },
    defaultVariants: { size: "sm", tone: "info" },
    compoundVariants: [{
      size: "sm",
      tone: ["warn", "info"],
      class: "accent",
      className: "strong",
    }],
  });
  it("uses defaults for undefined selectors and applies matching compound classes before overrides", () => {
    assertEquals(
      classes({ size: undefined, tone: "warn", class: "extra", className: "last" }),
      "base small orange accent strong extra last",
    );
    assertEquals(classes(), "base small blue accent strong");
  });
  it("suppresses a null selector and requires every compound condition", () => {
    assertEquals(classes({ size: null }), "base blue");
    assertEquals(classes({ tone: "quiet" }), "base small grey");
    assertEquals(classes({ size: "lg" }), "base large blue");
  });
  it("preserves numeric zero as a variant key", () => {
    const depth = cva("panel", {
      variants: { level: { 0: "flat", 1: "raised" } },
      defaultVariants: { level: 1 },
    });
    assertEquals(depth({ level: 0 }), "panel flat");
  });
});
