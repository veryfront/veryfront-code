#!/usr/bin/env -S deno test --allow-all
/**
 * Feature Tests: Framework Module Imports
 *
 * Tests that veryfront/* framework imports work correctly:
 * - veryfront/head - <Head> component for managing document head
 * - veryfront/router - useRouter hook for navigation
 * - veryfront/context - usePageContext hook for page data
 *
 * These imports should resolve to the framework's bundled modules without
 * causing dual React instances or module resolution errors.
 */
import "../../_helpers/contract-init.ts";

import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import {
  REMOVED_BUT_LOADED_IN_API_ROUTES,
  REMOVED_BUT_LOADED_IN_PAGES,
  REMOVED_ENTRY_POINTS,
  REMOVED_NAMES,
} from "../../fixtures/removed-entry-points.ts";
import {
  createProject,
  ensureBinaryCompiled,
  expectPage,
  expectServer,
  fetchPage,
  layouts,
  pages,
  withServer,
} from "../setup/index.ts";

describe("Feature: Framework Module Imports", {
  sanitizeOps: false,
  sanitizeResources: false,
}, () => {
  beforeAll(async () => {
    await ensureBinaryCompiled();
  });

  describe("veryfront/head", () => {
    it("should render pages with Head component import", async () => {
      const projectDir = await createProject("head-import", pages.withHead);

      await withServer(projectDir, async (server) => {
        const { response, html } = await fetchPage(server, "/");

        expectPage(html, response)
          .toRender()
          .withElement("content")
          .withText("Page with Head")
          .withoutErrors();

        expectServer(server).withoutErrors();
      });
    });

    it("should work with Head in layout files", async () => {
      const projectDir = await createProject("head-in-layout", pages.basic, {
        files: {
          "pages/layout.tsx": layouts.withHead,
        },
      });

      await withServer(projectDir, async (server) => {
        const { response, html } = await fetchPage(server, "/");

        expectPage(html, response)
          .toRender()
          .withLayout()
          .withoutErrors();

        expectServer(server).withoutErrors();
      });
    });
  });

  describe("veryfront/router", () => {
    it("should render pages with useRouter hook", async () => {
      const projectDir = await createProject("router-import", pages.withRouter);

      await withServer(projectDir, async (server) => {
        const { response, html } = await fetchPage(server, "/");

        expectPage(html, response)
          .toRender()
          .withElement("content")
          .withText("Path:")
          .withoutErrors();

        expectServer(server).withoutErrors();
      });
    });

    it("should work with useRouter in layout files", async () => {
      const projectDir = await createProject("router-in-layout", pages.basic, {
        files: {
          "pages/layout.tsx": layouts.withRouter,
        },
      });

      await withServer(projectDir, async (server) => {
        const { response, html } = await fetchPage(server, "/");

        expectPage(html, response)
          .toRender()
          .withLayout()
          .withElement("layout-nav")
          .withoutErrors();

        expectServer(server).withoutErrors();
      });
    });
  });

  describe("veryfront/context", () => {
    it("should render pages with usePageContext hook", async () => {
      const projectDir = await createProject("context-import", pages.withPageContext);

      await withServer(projectDir, async (server) => {
        const { response, html } = await fetchPage(server, "/");

        expectPage(html, response)
          .toRender()
          .withElement("content")
          .withoutErrors();

        expectServer(server).withoutErrors();
      });
    });

    it("should share context between layout and page", async () => {
      const projectDir = await createProject(
        "shared-context",
        pages.withPageContext,
        {
          files: {
            "pages/layout.tsx": layouts.withPageContext,
          },
        },
      );

      await withServer(projectDir, async (server) => {
        const { response, html } = await fetchPage(server, "/");

        expectPage(html, response)
          .toRender()
          .withLayout()
          .withoutErrors();

        expectServer(server).withoutErrors();
      });
    });
  });

  describe("Multiple Framework Imports", () => {
    it("should handle multiple framework imports without React errors", async () => {
      const projectDir = await createProject("multi-import", pages.withHeadAndRouter);

      await withServer(projectDir, async (server) => {
        const { response, html } = await fetchPage(server, "/");

        expectPage(html, response)
          .toRender()
          .withoutReactErrors();

        expectServer(server).withoutReactErrors();
      });
    });

    it("should handle client components with useState and framework imports", async () => {
      const projectDir = await createProject(
        "client-with-framework",
        `
"use client";
import { useState } from "react";
import { Head } from "veryfront/head";

export default function Counter() {
  const [count] = useState(0);
  return (
    <>
      <Head><title>Counter</title></Head>
      <div id="content">Count: {count}</div>
    </>
  );
}
`,
      );

      await withServer(projectDir, async (server) => {
        const { response, html } = await fetchPage(server, "/");

        expectPage(html, response)
          .toRender()
          .withoutReactErrors();

        expectServer(server).withoutReactErrors();
      });
    });
  });

  describe("paths and names that left the package", () => {
    it("still loads them in API routes of an existing project", async () => {
      const files: Record<string, string> = {};
      const imports = [
        ...REMOVED_BUT_LOADED_IN_API_ROUTES.map((specifier) => [specifier, undefined] as const),
        ...Object.entries(REMOVED_NAMES),
      ];
      imports.forEach(([specifier, name], index) => {
        files[`pages/api/old${index}.ts`] = `import * as old from "${specifier}";
export function GET() {
  return Response.json({ found: ${name ? `"${name}" in old` : "typeof old === 'object'"} });
}
`;
      });
      const projectDir = await createProject("removed-paths-api", pages.basic, { files });

      await withServer(projectDir, async (server) => {
        for (const [index, [specifier]] of imports.entries()) {
          const response = await fetch(`http://127.0.0.1:${server.port}/api/old${index}`);
          const body = await response.text();
          assertEquals([specifier, response.status, body], [specifier, 200, '{"found":true}']);
        }
      });
    });

    // Agents, tools and workflows register in the host process, so a route in a
    // project worker cannot list them. This agent runs on the host and reports.
    const agentSource = (id: string, reply: string) => `
const event = (payload) =>
  new TextEncoder().encode("data: " + JSON.stringify(payload) + "\\n\\n");
export default {
  id: "${id}",
  config: { id: "${id}", system: "Test agent.", model: "anthropic/claude-sonnet-4-6" },
  generate: () => Promise.reject(new Error("not used")),
  stream() {
    const text = ${reply};
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(event({ type: "message-start", messageId: "message" }));
        controller.enqueue(event({ type: "text-start", id: "text" }));
        controller.enqueue(event({ type: "text-delta", id: "text", delta: text }));
        controller.enqueue(event({ type: "text-end", id: "text" }));
        controller.close();
      },
    });
    return Promise.resolve({
      toDataStreamResponse: () =>
        new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
    });
  },
  respond: () => Promise.resolve(new Response("not used")),
  getMemory() {
    throw new Error("not used");
  },
  getMemoryStats: () =>
    Promise.resolve({ totalMessages: 0, estimatedTokens: 0, type: "conversation" }),
  clearMemory: () => Promise.resolve(),
};
`;
    const isolation = {
      WORKER_ISOLATION_ENABLED: "1",
      WORKER_ISOLATION_API: "1",
      VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1",
    };

    it("still loads them in agent, tool and workflow files with isolation on", async () => {
      const imports = [
        ...REMOVED_ENTRY_POINTS.map((specifier) =>
          [specifier, `import * as old from "${specifier}";`] as const
        ),
        ...Object.entries(REMOVED_NAMES).map(([specifier, name]) =>
          [`${specifier}#${name}`, `import { ${name} as old } from "${specifier}";`] as const
        ),
        // Control: proves that a file with a failing import is reported.
        ["missing", `import * as old from "veryfront/not-there";`] as const,
      ];
      const files: Record<string, string> = {
        "agents/report.ts": `import { getAllAgentIds } from "veryfront/agent";
import { toolRegistry } from "veryfront/tool";
import { getAllWorkflowIds } from "veryfront/workflow";
` + agentSource(
          "report",
          `"ids:" + [...getAllAgentIds(), ...toolRegistry.getAll().keys(), ...getAllWorkflowIds()].join() + ":ids"`,
        ),
        "pages/api/report.ts": `import { createAgUiHandler } from "veryfront/agent";
export const POST = createAgUiHandler("report");
`,
      };
      imports.forEach(([, statement], index) => {
        const use = `${statement}\nif (old === undefined) throw new Error("gone");\n`;
        files[`agents/a${index}.ts`] = use + agentSource(`a${index}`, `"unused"`);
        files[`tools/t${index}.ts`] = `${use}import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
export default tool({
  id: "t${index}",
  description: "Test tool",
  inputSchema: defineSchema((v) => v.object({}))(),
  execute: () => ({}),
});
`;
        files[`workflows/w${index}.ts`] =
          `${use}import { step, workflow } from "veryfront/workflow";
export default workflow({ id: "w${index}", steps: () => [step("only", { tool: "t0" })] });
`;
      });
      const projectDir = await createProject("removed-paths-agents", pages.basic, { files });

      await withServer(projectDir, async (server) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/api/report`, {
          method: "POST",
          // A cookieless bearer caller is not a browser, so CSRF does not apply.
          headers: { authorization: "Bearer e2e-client", "content-type": "application/json" },
          body: JSON.stringify({
            threadId: "8c4f0b8e-2a63-4c55-9d43-0f5a4b8e7c11",
            messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "hello" }] }],
          }),
        });
        const body = await response.text();
        const ids = new Set(/ids:([^:]*):ids/.exec(body)?.[1]?.split(","));
        const failed = imports.flatMap(([label], index) =>
          ["a", "t", "w"].filter((kind) => !ids.has(`${kind}${index}`))
            .map((kind) => `${kind} ${label}`)
        );
        assertEquals(failed, ["a missing", "t missing", "w missing"], body.slice(0, 2000));
      }, { nodeEnv: "production", env: isolation });
    });

    it("still renders them in pages of an existing project", async () => {
      const files = Object.fromEntries(
        REMOVED_BUT_LOADED_IN_PAGES.map((specifier, index) => [
          `pages/old${index}.tsx`,
          `import * as old from "${specifier}";

export default function Old() {
  return <div id="content">{"loaded " + typeof old}</div>;
}
`,
        ]),
      );
      const projectDir = await createProject("removed-paths-page", pages.basic, { files });

      await withServer(projectDir, async (server) => {
        for (const [index, specifier] of REMOVED_BUT_LOADED_IN_PAGES.entries()) {
          const { response, html } = await fetchPage(server, `/old${index}`);
          assertEquals([specifier, response.status], [specifier, 200]);
          assertStringIncludes(html, "loaded object", specifier);
        }
      });
    });
  });
});
