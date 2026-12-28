import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import * as React from "react";
import { renderToString } from "react-dom/server";
import { wrapWithServerRenderContext } from "#veryfront/react/server-render-context.ts";
import { jsx, registerClientComponent } from "./jsx-runtime.ts";
import {
  materializeClientBoundaryChildren,
  parseClientBoundaryChildren,
} from "../client-boundary-payload.ts";

it("selects a client reference from the current project's source scope", () => {
  function SharedComponent() {
    return React.createElement("button", null, "Shared");
  }
  registerClientComponent(SharedComponent, "/_vf_modules/a.js#default", "source-a");
  registerClientComponent(SharedComponent, "/_vf_modules/b.js#default", "source-b");
  const element = jsx(SharedComponent, {});
  const render = (clientBoundaryScope: string) =>
    renderToString(wrapWithServerRenderContext(element, {
      clientBoundaryScope,
      registerHeadPayload: () => "",
    }));

  assertStringIncludes(render("source-a"), 'data-client-ref="/_vf_modules/a.js#default"');
  assertStringIncludes(render("source-b"), 'data-client-ref="/_vf_modules/b.js#default"');
  assertEquals(render("unregistered-source"), "<button>Shared</button>");
});

function renderBoundary(element: React.ReactNode, scope = "regression") {
  return renderToString(wrapWithServerRenderContext(element, {
    clientBoundaryScope: scope,
    registerHeadPayload: () => "",
  }));
}

it("keeps all server HTML when a client prop cannot round-trip", () => {
  function Card({ icon, date }: { icon?: React.ReactNode; date?: Date }) {
    return React.createElement("article", null, icon, date?.toISOString());
  }
  registerClientComponent(Card, "/_vf_modules/card.js#Card", "regression");
  const html = renderBoundary(jsx(Card, {
    icon: React.createElement("em", null, "ICON"),
    date: new Date("2026-01-01"),
  }));
  assertEquals(html, "<article><em>ICON</em>2026-01-01T00:00:00.000Z</article>");
});

it("preserves repeated JSON values in the boundary payload", () => {
  function Card() {
    return React.createElement("b", null, "Card");
  }
  registerClientComponent(Card, "/_vf_modules/card.js#Card", "regression");
  const data = { value: 1 };
  const html = renderBoundary(jsx(Card, { first: data, second: data }));
  assertStringIncludes(html, "&quot;second&quot;:{&quot;value&quot;:1}");
});

it("preserves authored child types passed to a compound client component", () => {
  function Item() {
    return React.createElement("li", null, "Item");
  }
  function List({ children }: { children: React.ReactNode }) {
    return React.createElement(
      "ul",
      null,
      React.Children.toArray(children).filter((child) =>
        React.isValidElement(child) && child.type === Item
      ),
    );
  }
  registerClientComponent(Item, "/_vf_modules/list.js#Item", "regression");
  registerClientComponent(List, "/_vf_modules/list.js#List", "regression");
  const element = jsx(List, { children: jsx(Item, {}) });
  assertStringIncludes(renderBoundary(element), "<ul><li>Item</li></ul>");
  assertEquals(renderToString(element), "<ul><li>Item</li></ul>");
});

it("keeps table row boundaries inside the authored table body", () => {
  function Row() {
    return React.createElement("tr", null, React.createElement("td", null, "Row"));
  }
  registerClientComponent(Row, "/_vf_modules/row.js#Row", "regression");
  const html = renderBoundary(jsx("table", { children: jsx("tbody", { children: jsx(Row, {}) }) }));
  assertStringIncludes(html, '<tbody data-client-ref="veryfront:fragment"');
  assertStringIncludes(html, "/_vf_modules/row.js#Row");
  assertStringIncludes(html, "<tr><td>Row</td></tr></tbody>");
});

it("retains server-owned context without creating a root that cannot reproduce it", () => {
  const Theme = React.createContext<string | null>(null);
  function Consumer() {
    const theme = React.useContext(Theme);
    if (!theme) throw new Error("Missing theme");
    return React.createElement("b", null, theme);
  }
  registerClientComponent(Consumer, "/_vf_modules/theme.js#Consumer", "regression");
  const html = renderBoundary(jsx(Theme.Provider, { value: "theme", children: jsx(Consumer, {}) }));
  assertEquals(html, "<b>theme</b>");
});

it("uses an authored table body root for several client rows and static siblings", () => {
  function Row() {
    return React.createElement("tr", null, React.createElement("td", null, "Row"));
  }
  registerClientComponent(Row, "/_vf_modules/rows.js#Row", "regression");
  const html = renderBoundary(jsx("table", {
    children: jsx("tbody", {
      children: [
        jsx(Row, {}, "a"),
        jsx(Row, {}, "b"),
        jsx("tr", { children: jsx("td", { children: "Static" }) }, "c"),
      ],
    }),
  }));
  assertStringIncludes(html, '<tbody data-client-ref="veryfront:fragment"');
  assertStringIncludes(
    html,
    "<tr><td>Row</td></tr><tr><td>Row</td></tr><tr><td>Static</td></tr></tbody>",
  );
  assertStringIncludes(html, "&quot;key&quot;:&quot;a&quot;");
});

it("keeps a numeric child a number through the boundary payload", async () => {
  function Count({ children }: { children: number }) {
    return React.createElement("output", null, children + 1);
  }
  registerClientComponent(Count, "/_vf_modules/count.js#Count", "regression");
  const html = renderBoundary(jsx(Count, { children: 1 }));
  const encoded = html.match(/data-rsc-children="([^"]*)"/)?.[1] ?? "";
  const nodes = parseClientBoundaryChildren(encoded.replaceAll("&quot;", '"'));
  const children = await materializeClientBoundaryChildren(
    nodes,
    { Fragment: React.Fragment, createElement: () => null },
    () => Promise.resolve(null),
  );
  assertEquals(children, [1]);
});
