import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { JSDOM } from "npm:jsdom@28.0.0";
import { renderToString } from "react-dom/server";
import { ProgressBar } from "./progress-bar.tsx";

describe("ProgressBar", () => {
  it("keeps the visible width and accessible value in sync at invalid and fractional inputs", () => {
    for (
      const [percent, expected] of [[-1, "0"], [104, "100"], [NaN, "0"], [Infinity, "0"], [
        7.5,
        "7.5",
      ]] as const
    ) {
      const tree: DocumentFragment = JSDOM.fragment(
        renderToString(<ProgressBar percent={percent} />),
      );
      const bar = tree.querySelector('[role="progressbar"]')!;
      assertEquals(bar.getAttribute("aria-label"), "Progress");
      assertEquals(bar.getAttribute("aria-valuenow"), expected);
      assertEquals(bar.querySelector("div")!.style.width, expected + "%");
    }
  });
  it("leaves indeterminate progress unquantified and uses the external label", () => {
    const tree: DocumentFragment = JSDOM.fragment(
      renderToString(<ProgressBar percent={75} indeterminate aria-labelledby="upload" />),
    );
    const bar = tree.querySelector('[role="progressbar"]')!;
    assertEquals(bar.getAttribute("aria-labelledby"), "upload");
    assert(!bar.hasAttribute("aria-label"));
    assert(!bar.hasAttribute("aria-valuenow"));
  });
});
