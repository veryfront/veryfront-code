import { renderToString } from "react-dom/server";
import { JSDOM } from "npm:jsdom@28.0.0";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { AspectRatio } from "./aspect-ratio.tsx";
import { Status } from "./status.tsx";
import { Shimmer } from "./shimmer.tsx";

it("marks square frames as landscape and narrow frames as portrait", () => {
  const tree: DocumentFragment = JSDOM.fragment(renderToString(
    <>
      <AspectRatio />
      <AspectRatio ratio={0.75} />
    </>,
  ));
  const frames = Array.from(tree.querySelectorAll("div"));
  assertEquals(frames.map((frame) => [frame.dataset.orientation, frame.style.aspectRatio]), [[
    "landscape",
    "1",
  ], ["portrait", "0.75"]]);
});

it("keeps the status text available to screen readers in dot-only mode", () => {
  const tree: DocumentFragment = JSDOM.fragment(
    renderToString(<Status color="red" showLabel={false} label="Failed" />),
  );
  const label = tree.querySelector(".sr-only");
  assert(label);
  assertEquals(label.textContent, "Failed");
  assert(!label.closest('[aria-hidden="true"]'));
});

it("scales shimmer spread with the label and falls back for rich content", () => {
  const tree: DocumentFragment = JSDOM.fragment(renderToString(
    <>
      <Shimmer spread={3} duration={1}>Wait</Shimmer>
      <Shimmer>
        <b>Wait</b>
      </Shimmer>
    </>,
  ));
  const labels = Array.from(tree.querySelectorAll("span"));
  assertEquals(labels.map((label) => label.style.getPropertyValue("--spread")), ["12px", "40px"]);
  assertEquals(labels[0]!.style.animationDuration, "1s");
});
