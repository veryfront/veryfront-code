import "../../_helpers/context.ts";
import { assertEquals, assertMatch, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const counter = `"use client";
import { useState } from "react";
export default function Counter() {
  const [count, setCount] = useState(0);
  return <button id="counter" onClick={() => setCount(count + 1)}>{count}</button>;
}`;

describe("stored server pages with page-only client imports", () => {
  for (const environment of ["preview", "production"] as const) {
    for (const extension of ["tsx", "mdx"] as const) {
      it(`marks the ${extension} page client boundary in ${environment}`, async () => {
        await withStoredSite({
          name: `page-islands-${extension}`,
          router: "app",
          isolated: true,
          environment,
          files: {
            "app/layout.tsx":
              "export default function Layout({ children }) { return <html><body>{children}</body></html>; }",
            "components/Counter.tsx": counter,
            [`app/text/page.${extension}`]: extension === "tsx"
              ? 'import Counter from "../../components/Counter.tsx"; export default function Page() { return <main><Counter /></main>; }'
              : 'import Counter from "../../components/Counter.tsx";\n\n# Counter\n\n<Counter />',
          },
        }, async (request) => {
          const response = await request("/text");
          const html = await response.text();
          assertEquals(response.status, 200, html);
          assertMatch(html, /veryfront-client-boundary/);
          assertStringIncludes(
            html,
            'data-client-ref="/_vf_modules/components/Counter.tsx.js?vf_source=exact#default"',
          );
        });
      });
    }
  }
});
