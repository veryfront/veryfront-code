import "#veryfront/schemas/_test-setup.ts";
/**
 * Worker-realm page composition. Integration rather than unit: it installs
 * the server-render context registry and the worker React key on globalThis,
 * and the React key cannot be removed once published.
 */
import { assert, assertEquals, assertMatch, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { WORKER_RENDER_REACT_KEY as PLUGIN_REACT_KEY } from "#veryfront/routing/api/module-loader/worker-render-plugin.ts";
import {
  composeIsolatedPage,
  publishWorkerRenderReact,
  WORKER_RENDER_REACT_KEY,
} from "#veryfront/security/sandbox/worker-page-render.ts";
import { MAX_ISOLATED_HEAD_REGISTRATIONS } from "#veryfront/security/sandbox/worker-types.ts";

const REGISTRY_KEY = Symbol.for("veryfront.react.server-render-context-registry.v2");

interface FakeElement {
  type: unknown;
  props: Record<string, unknown> | null;
  children: unknown[];
}

const fakeReact = {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) =>
    ({ type, props, children }) as FakeElement,
};

const RENDER = {
  router: {
    domain: "http://localhost",
    path: "/",
    pathname: "/",
    params: {},
    query: {},
    isPreview: false,
  },
  pageContext: {},
};

/** The server render context the outermost provider hands to `<Head>`. */
function serverRenderContext(element: unknown): { registerHeadPayload(p: string): string } {
  const outer = element as FakeElement;
  assertEquals(outer.type, "ServerRenderProvider");
  return outer.props!.value as { registerHeadPayload(p: string): string };
}

function withFakeRegistry<T>(fn: () => T): T {
  const globals = globalThis as Record<symbol, unknown>;
  const previous = globals[REGISTRY_KEY];
  globals[REGISTRY_KEY] = { get: () => ({ Provider: "ServerRenderProvider" }) };
  try {
    return fn();
  } finally {
    if (previous === undefined) delete globals[REGISTRY_KEY];
    else globals[REGISTRY_KEY] = previous;
  }
}

describe("worker-page-render", () => {
  it("uses the same React key as the module plugin that links page imports", () => {
    assertEquals(WORKER_RENDER_REACT_KEY, PLUGIN_REACT_KEY);
  });

  it("notes a component that takes the query, and gives it unchanged", () => {
    const globals = globalThis as Record<symbol, unknown>;
    const contexts = ["veryfront.react.router-context", "veryfront.react.page-context"]
      .map((name) => Symbol.for(name));
    const previous = contexts.map((key) => globals[key]);
    for (const key of contexts) globals[key] = { Provider: key };
    try {
      const query = { page: "2" };
      const compose = () => {
        const composed = composeIsolatedPage(fakeReact, "Page", {}, [], [], {
          router: { ...RENDER.router, query },
          pageContext: { slug: "about", query },
        });
        const router = composed.element as FakeElement;
        const pageContext = router.children[0] as FakeElement;
        assertEquals([router.type, pageContext.type], contexts);
        const values = [router, pageContext].map(({ props }) =>
          props!.value as Record<string, unknown>
        );
        return { composed, values };
      };
      for (const index of [0, 1]) {
        const { composed, values } = compose();
        assertEquals(values[0]!.pathname, "/");
        assertEquals(values[1]!.slug, "about");
        assertEquals(Object.keys(values[index]!).includes("query"), true);
        assertEquals(composed.tookQuery(), false);
        assertEquals(values[index]!.query, query);
        assertEquals(composed.tookQuery(), true);
        assertEquals(Deno.inspect(values[index]).includes("Getter"), false);
        const other = { page: "3" };
        const assign = () => {
          values[index]!.query = other;
        };
        // The router can't be changed.
        if (index === 0) assertThrows(assign, TypeError);
        else assign();
        assertEquals(values[index]!.query, index === 0 ? query : other);
      }
    } finally {
      contexts.forEach((key, index) => {
        if (previous[index] === undefined) delete globals[key];
        else globals[key] = previous[index];
      });
    }
  });

  it("wraps the page in its layouts innermost first", () => {
    const composed = composeIsolatedPage(
      fakeReact,
      "Page",
      { title: "t" },
      ["Inner", "Outer"],
      [{ inner: 1 }, { outer: 2 }],
      RENDER,
    );
    let element = composed.element as FakeElement;
    const types: unknown[] = [];
    while (element && typeof element === "object" && "type" in element) {
      types.push(element.type);
      element = element.children[0] as FakeElement;
    }
    assertEquals(types.filter((type) => typeof type === "string"), ["Outer", "Inner", "Page"]);
  });

  it("mints unique 48-hex head tokens, dedupes payloads and caps registrations", () => {
    withFakeRegistry(() => {
      const composed = composeIsolatedPage(fakeReact, "Page", {}, [], [], RENDER);
      const context = serverRenderContext(composed.element);

      const first = context.registerHeadPayload("[1]");
      assertMatch(first, /^[a-f0-9]{48}$/);
      assertEquals(context.registerHeadPayload("[1]"), first);
      const tokens = new Set([first]);
      for (let index = 2; index <= MAX_ISOLATED_HEAD_REGISTRATIONS; index++) {
        tokens.add(context.registerHeadPayload(`[${index}]`));
      }
      assertEquals(tokens.size, MAX_ISOLATED_HEAD_REGISTRATIONS);
      assertThrows(() => context.registerHeadPayload("[overflow]"));
      assertEquals(composed.headRegistrations().length, MAX_ISOLATED_HEAD_REGISTRATIONS);
      assert(composed.headRegistrations().every(({ token }) => tokens.has(token)));
    });
  });

  it("publishes the renderer's React once and refuses a foreign React", () => {
    const react = { createElement: () => null };
    publishWorkerRenderReact(react);
    publishWorkerRenderReact(react);
    assertEquals(
      (globalThis as Record<symbol, unknown>)[Symbol.for(WORKER_RENDER_REACT_KEY)],
      react,
    );
    assertThrows(() => publishWorkerRenderReact({ createElement: () => null }));
  });
});
