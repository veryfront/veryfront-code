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

  describe("a failure the hook answered with setup", () => {
    /**
     * What `useChat` builds for a run the AG-UI route refused with
     * NO_MODEL_CREDENTIALS: the heading leads, the two ways to get a model
     * follow, and `message` keeps the runtime's own sentence for a log.
     */
    const noCredentials = (): Error =>
      Object.assign(
        new Error(
          "No model credentials configured. Run veryfront login or set VERYFRONT_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, or GOOGLE_API_KEY.",
        ),
        {
          code: "NO_MODEL_CREDENTIALS",
          guidance: [
            "No provider key or linked Cloud project found. To use hosted models, choose one:",
            "Veryfront Cloud AI Gateway: run veryfront login, then run veryfront dev.",
            "Your own key, on this machine: set OPENAI_API_KEY in .env.",
          ],
        },
      );

    it("leads with the guidance instead of the runtime's sentence", () => {
      const html = renderToString(<ErrorBanner error={noCredentials()} onRetry={() => {}} />);

      assertStringIncludes(
        html,
        "No provider key or linked Cloud project found. To use hosted models, choose one:",
      );
      assert(
        !html.includes("Run veryfront login or set VERYFRONT_API_KEY"),
        "the runtime's own sentence gives way to the setup the reader can act on",
      );
    });

    it("draws each further line on its own, as block spans inside the paragraph", () => {
      const html = renderToString(<ErrorBanner error={noCredentials()} />);

      // AlertContent is a paragraph, so each line is a block span rather than a
      // list item, which a <p> may not hold.
      assert(
        !/<(ul|ol|li)[\s>]/.test(html),
        `the lines are not list markup: ${html.slice(0, 200)}`,
      );
      assertStringIncludes(html, '<span class="mt-1 block">Veryfront Cloud AI Gateway');
      assertStringIncludes(
        html,
        '<span class="mt-1 block">Your own key, on this machine: set OPENAI_API_KEY in .env.',
      );
    });

    it("offers no retry: the next send reaches the same environment", () => {
      const html = renderToString(<ErrorBanner error={noCredentials()} onRetry={() => {}} />);

      assert(
        !html.includes("Try again"),
        "a retry would fail identically until a key or project exists",
      );
    });

    it("leaves a failure with no guidance on its own message and retry", () => {
      // A local engine that failed to load answers NO_AI_AVAILABLE, which a
      // provider key would not fix, so the hook attaches no setup and the
      // notice reads exactly as it did before.
      const html = renderToString(
        <ErrorBanner
          error={Object.assign(new Error("Local model unavailable"), { code: "NO_AI_AVAILABLE" })}
          onRetry={() => {}}
        />,
      );

      assertStringIncludes(html, "Local model unavailable");
      assertStringIncludes(html, "Try again");
      assert(!html.includes("mt-1 block"), "no guidance lines are drawn");
    });

    it("ignores an empty guidance list", () => {
      const html = renderToString(
        <ErrorBanner
          error={Object.assign(new Error("boom"), { guidance: [] })}
          onRetry={() => {}}
        />,
      );

      assertStringIncludes(html, "boom");
      assertStringIncludes(html, "Try again");
    });
  });
});
