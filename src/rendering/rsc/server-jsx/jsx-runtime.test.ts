import {
  assertEquals,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import * as React from "react";
import { renderToString } from "react-dom/server";
import { wrapWithServerRenderContext } from "#veryfront/react/server-render-context.ts";
import { jsx, registerClientComponent, unwrapServerBoundaryType } from "./jsx-runtime.ts";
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

it("keeps the selected option when a server select owns client options", () => {
  function Option({ value }: { value: string }) {
    return React.createElement("option", { value }, value);
  }
  registerClientComponent(Option, "/_vf_modules/option.js#Option", "regression");
  for (const props of [{ defaultValue: "b" }, { value: "b", onChange: () => {} }]) {
    const options = ["a", "b"].map((value) => jsx(Option, { value }, value));
    for (const children of [options, jsx("optgroup", { label: "Letters", children: options })]) {
      const html = renderBoundary(jsx("select", { ...props, children }));
      assertStringIncludes(html, '<option value="b" selected="">b</option>');
      assertEquals(html.includes("data-client-ref"), false);
    }
  }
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
  const encoded = /data-rsc-children="([^"]*)"/.exec(html)?.[1] ?? "";
  const nodes = parseClientBoundaryChildren(encoded.replaceAll("&quot;", '"'));
  const children = await materializeClientBoundaryChildren(
    nodes,
    { Fragment: React.Fragment, createElement: () => null },
    () => Promise.resolve(null),
  );
  assertEquals(children, [1]);
});

it("keeps server HTML when array children would lose their shape in the browser", () => {
  function Rows({ children }: { children: string[] }) {
    return React.createElement(
      "ul",
      null,
      children.map((c) => React.createElement("li", { key: c }, c)),
    );
  }
  registerClientComponent(Rows, "/_vf_modules/rows.js#Rows", "regression");
  for (const children of [[], ["only"], [["nested"]], ["a", null]]) {
    const html = renderBoundary(jsx(Rows, { children } as never));
    assertEquals(html.includes("data-client-ref"), false, JSON.stringify(children));
  }
  assertStringIncludes(
    renderBoundary(jsx(Rows, { children: ["a", "b"] } as never)),
    'data-client-ref="/_vf_modules/rows.js#Rows"',
  );
});

it("hydrates a client component whose prop name starts with on", () => {
  function Status({ online }: { online: boolean }) {
    return React.createElement("b", null, String(online));
  }
  registerClientComponent(Status, "/_vf_modules/status.js#Status", "regression");
  const html = renderBoundary(jsx(Status, { online: true }));
  assertStringIncludes(html, 'data-client-ref="/_vf_modules/status.js#Status"');
  assertStringIncludes(html, "&quot;online&quot;:true");
});

it("registers a lazy client export", () => {
  const Lazy = React.lazy(() => Promise.resolve({ default: () => React.createElement("i") }));
  registerClientComponent(Lazy, "/_vf_modules/lazy.js#Lazy", "regression");
  // A registered export is wrapped in a boundary; an ignored one keeps its type.
  assertEquals(jsx(Lazy as never, {}).type === Lazy, false);
});

it("unwraps boundary wrappers to the authored type outside a React render", () => {
  function Button() {
    return React.createElement("button", null, "Authored");
  }
  registerClientComponent(Button, "/_vf_modules/button.js#default", "unwrap");
  const wrapper = jsx(Button, {}).type;

  assertEquals(wrapper === Button, false);
  assertEquals(unwrapServerBoundaryType(wrapper), Button);
  assertEquals(unwrapServerBoundaryType("section"), "section");
});

it("preserves React 18 context consumers as authored render-function elements", async () => {
  // Deno can load the pinned React 18 package. Node and Bun install only
  // React 19, so model the legacy consumer with a separate provider there.
  const Theme = isDeno
    ? (await import(import.meta.resolve("npm:react@18.3.1"))).default.createContext("default")
    : {
      Consumer: {
        $$typeof: Symbol.for("react.context"),
        Provider: { $$typeof: Symbol.for("react.provider") },
      },
    };
  const render = (theme: string) => React.createElement("span", null, theme);

  const consumer = jsx(Theme.Consumer, { children: render });
  assertStrictEquals(consumer.type, Theme.Consumer);
  assertEquals(consumer.props, { children: render });
});
