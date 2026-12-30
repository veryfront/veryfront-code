import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import type { Source } from "./sources.tsx";
import { Sources, useSources } from "./sources.tsx";

const sources: Source[] = [
  {
    title: "Agent guide",
    url: "/docs/guides/agents",
    score: 0.92,
    snippet: "Agents emit AG-UI events.",
  },
  {
    title: "Workflow guide",
    url: "/docs/guides/workflows",
    score: 0.76,
    snippet: "Workflows model durable steps.",
  },
];

describe("Sources", () => {
  it("renders nothing when the source list is empty", () => {
    const html = renderToString(<Sources sources={[]} />);
    assertEquals(html, "");
  });

  it("renders a numbered pill per source", () => {
    const html = renderToString(<Sources sources={sources} />);
    assertStringIncludes(html, "Agent guide");
    assertStringIncludes(html, "Workflow guide");
    assertStringIncludes(html, "flex flex-wrap gap-2");
  });

  it("names a document source by its title and page", () => {
    const html = renderToString(
      <Sources sources={[{ title: "moby-dick-100.pdf", page: 52 }]} />,
    );
    assertStringIncludes(html, "moby-dick-100.pdf");
    assertStringIncludes(html, "p. 52");
  });

  it("opens the cited page and passage unless the app handles the click", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: "https://example.com/",
    });
    const restore = installComponentDom(dom, {
      windowGlobals: ["self", "innerWidth", "innerHeight"],
    });
    try {
      const root = createRoot(document.getElementById("root")!);
      const book = { title: "moby-dick-100.pdf", page: 52, snippet: "a perpendicular side ladder" };
      flushSync(() => root.render(<Sources sources={[book]} />));
      const chip = document.querySelector("button");
      assert(chip);
      flushSync(() => chip.click());
      const card = document.querySelector("[data-citation-card]");
      assert(card, "Expected the source chip to open the citation card");
      assertEquals(card.querySelector("p")?.textContent, "moby-dick-100.pdf · p. 52");
      assertEquals(card.querySelector("blockquote")?.textContent, book.snippet);
      assertEquals(chip.getAttribute("aria-expanded"), "true");
      flushSync(() => chip.click());
      assertEquals(document.querySelector("[data-citation-card]"), null);

      const clicks: Source[] = [];
      flushSync(() => {
        root.render(<Sources sources={[book]} onSourceClick={(source) => clicks.push(source)} />);
      });
      flushSync(() => document.querySelector("button")!.click());
      assertEquals(clicks, [book]);
      assertEquals(document.querySelector("[data-citation-card]"), null);

      const composedClicks: Array<[Source, number]> = [];
      let pillClicks = 0;
      flushSync(() => {
        root.render(
          <Sources
            sources={sources}
            onSourceClick={(source, index) => composedClicks.push([source, index])}
          >
            <Sources.List>
              <Sources.Pill source={book} index={1} />
              <Sources.Pill source={book} index={2} onClick={() => pillClicks++} />
            </Sources.List>
          </Sources>,
        );
      });
      const [inherited, explicit] = document.querySelectorAll("button");
      flushSync(() => inherited!.click());
      flushSync(() => explicit!.click());
      assertEquals(composedClicks, [[book, 1]]);
      assertEquals(pillClicks, 1);
      assertEquals(document.querySelector("[data-citation-card]"), null);
      await unmountReactRoot(root);
    } finally {
      restore();
    }
  });

  it("renders custom items through the canonical collection callback", () => {
    const rendered: string[] = [];
    const html = renderToString(
      <Sources
        sources={sources}
        renderItem={({ item, index }) => {
          rendered.push(`${index}:${item.title}`);
          return <span>{`${index}: ${item.title}`}</span>;
        }}
      />,
    );

    assertStringIncludes(html, "0: Agent guide");
    assertStringIncludes(html, "1: Workflow guide");
    assertEquals(rendered, ["0:Agent guide", "1:Workflow guide"]);
  });
});

// The composability contract: a consuming developer must be able to recompose
// the row, and restyle a part. If these fail, `Sources` is not composable —
// these tests ARE the definition.
describe("Sources — hover preview", () => {
  it("previews the passage as plain text, without the markdown it was stored in", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: "https://example.com/",
    });
    const restore = installComponentDom(dom);

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "Expected root element to exist");
      const root = createRoot(rootElement);
      flushSync(() => {
        root.render(
          <Sources
            sources={[{
              title: "House Sitter Guide",
              snippet: "## Wind Safety Tip – Avoid having the **front door** open",
            }]}
          />,
        );
      });

      const pill = document.querySelector("button");
      assert(pill, "Expected a source pill");
      pill.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await waitFor(() => document.querySelector("p") !== null);
      assertEquals(
        document.querySelector("p")?.textContent,
        "Wind Safety Tip – Avoid having the front door open",
      );

      await unmountReactRoot(root);
    } finally {
      restore();
    }
  });
});

describe("Sources — composability contract", () => {
  it("recomposes: a caller can render Sources.Pill children directly", () => {
    const html = renderToString(
      <Sources sources={sources}>
        <Sources.List>
          <Sources.Pill source={sources[1]!} index={1} />
          <Sources.Pill source={sources[0]!} index={0} />
        </Sources.List>
      </Sources>,
    );
    // Custom order: the second source's pill renders before the first.
    assert(
      html.indexOf("Workflow guide") < html.indexOf("Agent guide"),
      "expected Workflow guide to render before Agent guide in the recomposed row",
    );
  });

  it("restyles: className on a sub-part is merged onto its wrapper", () => {
    const html = renderToString(
      <Sources sources={sources}>
        <Sources.List className="vf-custom-list-class" />
      </Sources>,
    );
    assertStringIncludes(html, "vf-custom-list-class");
  });

  it("useSources throws outside a Sources", () => {
    function Orphan() {
      useSources();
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
