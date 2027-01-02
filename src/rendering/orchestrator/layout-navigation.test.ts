import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { LayoutItem } from "#veryfront/types";
import { destinationNeedsDocument } from "./layout-navigation.ts";

function layoutNeedsDocument(
  nestedLayouts: LayoutItem[],
  adapter: ReturnType<typeof createMockAdapter>,
) {
  return destinationNeedsDocument({
    adapter,
    config: undefined,
    projectDir: "/project",
    nestedLayouts,
    pageInfo: {
      resolvedRouter: "app",
      entity: {
        path: "/project/app/page.tsx",
        content: "export default () => <article />",
        type: "page",
        id: "page",
        slug: "/",
        frontmatter: {},
      },
    },
  });
}

describe("navigation to a layout", () => {
  const root = { kind: "tsx", componentPath: "/project/app/layout.tsx" } as const;
  const nested = { kind: "tsx", path: "/project/app/about/layout.tsx" } as const;

  it("uses the current destination chain, including nested and edited layouts", async () => {
    const adapter = createMockAdapter();
    const { fs } = adapter;
    fs.files.set(root.componentPath, "export default props => props.children");
    fs.files.set(nested.path, "export default () => <html><body /></html>");
    assertEquals(await layoutNeedsDocument([], adapter), false);
    assertEquals(await layoutNeedsDocument([root], adapter), false);
    assertEquals(await layoutNeedsDocument([root, nested], adapter), true);
    fs.files.set(nested.path, "const Layout = () => <section />; export default Layout");
    assertEquals(await layoutNeedsDocument([root, nested], adapter), false);
    fs.files.set(nested.path, "function Layout() { return <article />; } export default Layout");
    assertEquals(await layoutNeedsDocument([root, nested], adapter), false);
  });

  it("keeps a document load when the root can be html or is unknown", async () => {
    const adapter = createMockAdapter();
    const { fs } = adapter;
    assertEquals(await layoutNeedsDocument([root], adapter), true);
    for (
      const code of [
        "export default () => test ? <html><body /></html> : <main />",
        "export default () => <Shell />",
        "export default () => <main />" + " ".repeat(20_000),
        "export default () => <hTml><body /></hTml>",
        "export default () => { if (test) return <html />; return <main />; }",
        "export default function Layout() { const children = <html><body /></html>; return children; }",
        "export default () => React.createElement('html')",
        "export { default } from './shell'",
        "export default (",
      ]
    ) {
      fs.files.set(root.componentPath, code);
      assertEquals(await layoutNeedsDocument([root], adapter), true, code);
    }
  });
});
