import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { AgentAvatar } from "./agent-avatar.tsx";

// AgentAvatar's fallback chain: avatarUrl image, then the agent's dot face
// (as Studio draws it), then delegating to ModelAvatar.
describe("AgentAvatar", () => {
  it("renders an <img> when avatarUrl is provided", () => {
    const html = renderToString(
      <AgentAvatar avatarUrl="https://example.com/agent.png" name="Ada" />,
    );
    assertStringIncludes(html, 'src="https://example.com/agent.png"');
    assertStringIncludes(html, 'aria-hidden="true"');
    // avatarUrl takes priority over the dot face.
    assert(!html.includes("data-agent-face"), "the image must win over the face");
  });

  it("wears Studio's dot face on its tile colour when there is no avatarUrl, never an initial", () => {
    const html = renderToString(<AgentAvatar name="House Sitter Helper" />);
    assertStringIncludes(html, 'data-agent-face="');
    assertStringIncludes(html, 'data-dot="eye"');
    assert(!html.includes(">H<"), "an agent never wears a person's initial");
    assert(!html.includes("<img"), "no avatarUrl means no <img> is rendered");
  });

  it("gives the same name the same face and colour as Studio does", () => {
    // Studio's agentMarkOf: "House Sitter Helper" -> tower on red #DA5D5D;
    // "Payments Desk" -> walker on teal #45B9BB.
    const helper = renderToString(<AgentAvatar name="  House Sitter Helper " />);
    assertStringIncludes(helper, 'data-agent-face="tower"');
    assertStringIncludes(helper, 'fill="#DA5D5D"');
    const desk = renderToString(<AgentAvatar name="Payments Desk" />);
    assertStringIncludes(desk, 'data-agent-face="walker"');
    assertStringIncludes(desk, 'fill="#45B9BB"');
  });

  it("delegates to ModelAvatar when neither avatarUrl nor name is given", () => {
    const html = renderToString(<AgentAvatar model="claude-3-opus" />);
    // ModelAvatar renders an svg logomark for a resolved provider — not an
    // initial letter or <img>.
    assertStringIncludes(html, "<svg");
    assert(!html.includes("<img"));
  });

  it("merges a custom className onto the rendered element", () => {
    const html = renderToString(<AgentAvatar name="Ada" className="vf-custom-avatar" />);
    assertStringIncludes(html, "vf-custom-avatar");
  });

  it("keeps its size inside a parent that sizes descendant icons", () => {
    // Pill and CommandItem set `[&_svg]:size-*` on their children. The size
    // class sits on a wrapper and the face fills it with an inline size, so
    // those selectors cannot shrink the face below a picture's size.
    const html = renderToString(<AgentAvatar name="Ada" className="size-5" />);
    assert(/^<span[^>]*\bsize-5\b/.test(html), `the wrapper carries the size: ${html}`);
    assert(!/<svg[^>]*\bsize-5\b/.test(html), "the svg never carries the size class");
    assertStringIncludes(html, 'style="width:100%;height:100%;display:block"');
  });

  it("tries a new picture after the last one failed to load", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: "https://example.com/",
    });
    const restore = installComponentDom(dom);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);
      flushSync(() => {
        root.render(<AgentAvatar name="Ada" avatarUrl="https://example.com/broken.png" />);
      });
      const broken = document.querySelector("img");
      assert(broken, "Expected the first picture");
      flushSync(() => {
        broken.dispatchEvent(new dom.window.Event("error"));
      });
      assert(document.querySelector("[data-agent-face]"), "a broken picture shows the face");

      flushSync(() => {
        root.render(<AgentAvatar name="Ada" avatarUrl="https://example.com/agent.png" />);
      });
      assertEquals(
        document.querySelector("img")?.getAttribute("src"),
        "https://example.com/agent.png",
      );

      await unmountReactRoot(root);
    } finally {
      restore();
    }
  });
});
