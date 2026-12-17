import { renderToString } from "react-dom/server";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { FakeTime } from "#std/testing/time";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { Reasoning, useReasoning } from "./reasoning.tsx";

describe("Reasoning — default anatomy", () => {
  it("renders the collapsed 'Thought for a few seconds' trigger when it didn't stream here", () => {
    const html = renderToString(<Reasoning text="Let me think about this." />);
    assertStringIncludes(html, "Thought for a few seconds");
    // Not streaming and no defaultOpen: the disclosure starts collapsed, so the
    // reasoning body markdown does not render.
    assert(
      !html.includes("Let me think about this."),
      "expected the collapsed body to be absent",
    );
  });

  it("opens automatically and shows the 'Thinking...' shimmer while streaming", () => {
    const html = renderToString(<Reasoning text="Working it out..." isStreaming />);
    assertStringIncludes(html, "Thinking...");
    assertStringIncludes(html, "Working it out...");
  });

  it("honors a controlled open prop even when not streaming", () => {
    const html = renderToString(<Reasoning text="Visible body text." open />);
    assertStringIncludes(html, "Visible body text.");
  });

  it("overrides the trigger labels via the labels prop", () => {
    const html = renderToString(
      <Reasoning
        text="Body"
        isStreaming
        labels={{ thinking: "Pondering...", thought: "Pondered" }}
      />,
    );
    assertStringIncludes(html, "Pondering...");

    const idle = renderToString(<Reasoning text="Body" labels={{ thought: "Pondered" }} />);
    assertStringIncludes(idle, "Pondered", "thought label override renders when idle");
    assert(
      !idle.includes("Thought for a few seconds"),
      "the default thought label must not render when overridden",
    );
  });
});

describe("Reasoning — composability contract", () => {
  it("recomposes: custom children replace the default trigger + content", () => {
    const html = renderToString(
      <Reasoning text="Composed body" open>
        <Reasoning.Content>
          <span data-testid="custom-reasoning-body">custom body</span>
        </Reasoning.Content>
      </Reasoning>,
    );
    assertStringIncludes(html, "custom-reasoning-body");
    assert(
      !html.includes("Composed body"),
      "the custom Content children should replace the default markdown",
    );
  });

  it("restyles: className merges onto the Root wrapper", () => {
    const html = renderToString(
      <Reasoning text="Body" className="vf-custom-reasoning" />,
    );
    assertStringIncludes(html, "vf-custom-reasoning");
  });

  it("useReasoning throws outside a Reasoning", () => {
    function Orphan() {
      useReasoning();
      return null;
    }
    let threw = false;
    try {
      renderToString(<Orphan />);
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
  });
});

describe("Reasoning — how long it thought", () => {
  it("says how many seconds it thought once streaming ends in this session", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const restore = installComponentDom(dom);
    const time = new FakeTime(1_000_000);
    const host = dom.window.document.getElementById("root") as unknown as HTMLElement;
    const root = createRoot(host);
    try {
      flushSync(() => root.render(<Reasoning text="Checking page 87." isStreaming />));
      assertStringIncludes(host.textContent ?? "", "Thinking...");
      time.tick(12_400);
      flushSync(() => root.render(<Reasoning text="Checking page 87." isStreaming={false} />));
      assertStringIncludes(host.textContent ?? "", "Thought for 12 seconds");
      time.tick(5_000);
      flushSync(() => root.render(<Reasoning text="Checking page 87." isStreaming={false} />));
      assertStringIncludes(host.textContent ?? "", "Thought for 12 seconds");
      // A child agent's card reuses one block across thinking spans: it adds up.
      flushSync(() => root.render(<Reasoning text="Checking page 88." isStreaming />));
      time.tick(20_000);
      flushSync(() => root.render(<Reasoning text="Checking page 88." isStreaming={false} />));
      assertStringIncludes(host.textContent ?? "", "Thought for 32 seconds");
    } finally {
      // Real timers first: unmounting waits on a timer the fake clock never fires.
      time.restore();
      await unmountReactRoot(root);
      restore();
    }
  });
});
