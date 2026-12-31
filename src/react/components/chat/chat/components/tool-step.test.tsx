import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { JSDOM } from "npm:jsdom@28.0.0";
import { renderToString } from "react-dom/server";
import { ToolStep } from "./tool-step.tsx";

it("keeps the custom glyph while pending and replaces it on completion or failure", () => {
  for (const phase of ["running", "stopped", "failed", "done"] as const) {
    const row = JSDOM.fragment(
      renderToString(<ToolStep as="span" label="Search" phase={phase} icon={<i />} />),
    ).firstElementChild!;
    assertEquals(row.tagName, "SPAN");
    assertEquals(row.textContent, "Search");
    const glyph = row.querySelector('[aria-hidden="true"]');
    assert(glyph);
    assertEquals(Boolean(glyph.querySelector("i")), phase === "running" || phase === "stopped");
    assertEquals(Boolean(row.querySelector('[style*="animation-duration"]')), phase === "running");
  }
});
