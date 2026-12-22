import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { renderToString } from "react-dom/server";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { ErrorBanner } from "./error-banner.tsx";

describe("ErrorBanner", () => {
  it("renders the error message", () => {
    const html = renderToString(<ErrorBanner error={new Error("Something went wrong")} />);
    assertStringIncludes(html, "Something went wrong");
  });

  it("reads as Studio's failed-turn line: soft text, no box, an inline text retry", () => {
    const html = renderToString(<ErrorBanner error={new Error("boom")} onRetry={() => {}} />);
    assertStringIncludes(html, 'data-alert-tone="text"');
    assertStringIncludes(html, "bg-transparent");
    assert(!html.includes("alert-info-bg"), "the notice has no fill");
    assert(!html.includes("bg-[var(--primary)]"), "the retry is a text button, not a filled one");
    assert(
      /<p[^>]*>boom(<!-- -->)? <button/.test(html),
      "the retry sits inline at the end of the message",
    );
  });

  it("omits the retry action when onRetry is absent", () => {
    const html = renderToString(<ErrorBanner error={new Error("boom")} />);
    assert(!html.includes("<button"), "no onRetry means no retry button");
  });

  it("renders a retry button with the default label and icon when onRetry is given", () => {
    const html = renderToString(<ErrorBanner error={new Error("boom")} onRetry={() => {}} />);
    assertStringIncludes(html, "<button");
    assertStringIncludes(html, "Try again");
    assertStringIncludes(html, "<svg");
  });

  it("invokes onRetry when the retry button is clicked", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const restore = installComponentDom(dom, { windowGlobals: ["Event"] });
    let root: Root | undefined;
    let calls = 0;

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "root element exists");
      const createdRoot = createRoot(rootElement);
      root = createdRoot;
      flushSync(() => {
        createdRoot.render(<ErrorBanner error={new Error("boom")} onRetry={() => calls++} />);
      });

      const button = rootElement.querySelector<HTMLButtonElement>("button");
      assert(button, "retry button renders");
      flushSync(() => button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));

      assertEquals(calls, 1, "clicking the retry button invokes onRetry");
    } finally {
      if (root) await unmountReactRoot(root);
      restore();
    }
  });

  it("supports a custom retry label and icon override", () => {
    const html = renderToString(
      <ErrorBanner
        error={new Error("boom")}
        onRetry={() => {}}
        retryLabel="Retry now"
        icon={<span data-testid="custom-icon">!</span>}
      />,
    );
    assertStringIncludes(html, "Retry now");
    assertStringIncludes(html, "custom-icon");
  });

  it("keeps a centred, padded column when placed on its own", () => {
    const html = renderToString(
      <ErrorBanner error={new Error("boom")} className="vf-custom-banner" />,
    );
    assert(
      /^<div class="[^"]*max-w-\[850px\] mx-auto px-9 pb-6 vf-custom-banner"><div[^>]*role="alert"/
        .test(html),
      `the wrapper carries the column and the className: ${html.slice(0, 160)}`,
    );
  });

  it("brings no layout when drawn inline, and puts className on the notice", () => {
    const html = renderToString(
      <ErrorBanner layout="inline" error={new Error("boom")} className="vf-custom-banner" />,
    );
    assert(html.startsWith("<div"), "renders one element");
    assert(!/max-w-|mx-auto|px-9|pb-6/.test(html), "no column classes");
    assert(
      /^<div class="[^"]*vf-custom-banner"[^>]*role="alert"/.test(html),
      `className lands on the notice itself: ${html.slice(0, 160)}`,
    );
  });

  it("merges a custom className onto the wrapper", () => {
    const html = renderToString(
      <ErrorBanner error={new Error("boom")} className="vf-custom-banner" />,
    );
    assertStringIncludes(html, "vf-custom-banner");
  });
});
