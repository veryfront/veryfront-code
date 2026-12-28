import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import * as React from "react";
import { renderToString } from "react-dom/server";
import { wrapWithServerRenderContext } from "#veryfront/react/server-render-context.ts";
import { jsx, registerClientComponent } from "./jsx-runtime.ts";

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
