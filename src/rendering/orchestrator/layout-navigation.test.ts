import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { layoutNeedsDocument } from "./layout-navigation.ts";

describe("navigation to a layout", () => {
  const root = { kind: "tsx", componentPath: "/app/layout.tsx" } as const;
  const nested = { kind: "tsx", path: "/app/about/layout.tsx" } as const;

  it("uses the current destination chain, including nested and edited layouts", async () => {
    const { fs } = createMockAdapter();
    fs.files.set(root.componentPath, "export default props => props.children");
    fs.files.set(nested.path, "export default () => <html><body /></html>");
    assertEquals(await layoutNeedsDocument([], fs), false);
    assertEquals(await layoutNeedsDocument([root], fs), false);
    assertEquals(await layoutNeedsDocument([root, nested], fs), true);
    fs.files.set(nested.path, "const Layout = () => <section />; export default Layout");
    assertEquals(await layoutNeedsDocument([root, nested], fs), false);
    fs.files.set(nested.path, "function Layout() { return <article />; } export default Layout");
    assertEquals(await layoutNeedsDocument([root, nested], fs), false);
  });

  it("keeps a document load when the root can be html or is unknown", async () => {
    const { fs } = createMockAdapter();
    assertEquals(await layoutNeedsDocument([root], fs), true);
    for (
      const code of [
        "export default () => test ? <html><body /></html> : <main />",
        "export default () => <Shell />",
        "export default () => <hTml><body /></hTml>",
        "export default () => { if (test) return <html />; return <main />; }",
        "export default function Layout() { const children = <html><body /></html>; return children; }",
        "export default () => React.createElement('html')",
        "export { default } from './shell'",
        "export default (",
      ]
    ) {
      fs.files.set(root.componentPath, code);
      assertEquals(await layoutNeedsDocument([root], fs), true, code);
    }
  });
});
