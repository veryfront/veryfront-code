import {
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#std/testing/bdd";
import { compile } from "npm:@mdx-js/mdx@3.1.1";
import { parseBarrelJSDoc } from "./barrel-jsdoc.ts";

const CHECK_TEMP_PREFIX = "veryfront-api-reference-check-";

async function listCheckTempDirectories(tempRoot: string): Promise<string[]> {
  const paths: string[] = [];
  for await (const entry of Deno.readDir(tempRoot)) {
    if (entry.isDirectory && entry.name.startsWith(CHECK_TEMP_PREFIX)) {
      paths.push(entry.name);
    }
  }
  return paths.sort();
}

async function runGenerator(outputDir: string): Promise<string> {
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-read",
      "--allow-write",
      "--allow-run",
      "--allow-env",
      "scripts/docs/generate-api-reference.ts",
      "--output",
      outputDir,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(
    result.code,
    0,
    new TextDecoder().decode(result.stderr),
  );
  return new TextDecoder().decode(result.stdout);
}

async function readGeneratedReferenceSnapshot(
  outputDir: string,
): Promise<Array<{ path: string; contents: string }>> {
  const paths = ["index.md"];
  for await (const entry of Deno.readDir(`${outputDir}/veryfront`)) {
    if (entry.isFile && entry.name.endsWith(".md")) {
      paths.push(`veryfront/${entry.name}`);
    }
  }
  paths.sort();

  return await Promise.all(
    paths.map(async (path) => ({
      path,
      contents: await Deno.readTextFile(`${outputDir}/${path}`),
    })),
  );
}

async function assertGeneratedReferenceIsFormatted(
  outputDir: string,
): Promise<void> {
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "fmt",
      "--check",
      `--config=${Deno.cwd()}/deno.json`,
      `${outputDir}/index.md`,
      `${outputDir}/veryfront`,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(
    result.code,
    0,
    new TextDecoder().decode(result.stderr),
  );
}

describe("generate-api-reference", () => {
  it("preserves JSDoc tags inside fenced examples", () => {
    const parsed = parseBarrelJSDoc(`/**
 * Example module.
 *
 * @module example
 *
 * @example Decorated class
 * \`\`\`ts
 * @sealed
 * class Example {}
 * \`\`\`
 *
 * @remarks
 * The example remains intact.
 */`);

    assertEquals(parsed.examples, [{
      title: "Decorated class",
      code: "```ts\n@sealed\nclass Example {}\n```\n",
    }]);
    assertEquals(parsed.remarks, "The example remains intact.");
  });

  it("preserves JSDoc tags inside tilde-fenced examples", () => {
    const parsed = parseBarrelJSDoc(`/**
 * @module example
 * @example Decorated class
 * ~~~ts
 * @sealed
 * class Example {}
 * ~~~
 * @remarks
 * The example remains intact.
 */`);

    assertEquals(parsed.examples, [{
      title: "Decorated class",
      code: "~~~ts\n@sealed\nclass Example {}\n~~~",
    }]);
    assertEquals(parsed.remarks, "The example remains intact.");
  });

  it("preserves JSDoc tags inside fenced remarks", () => {
    const parsed = parseBarrelJSDoc(`/**
 * @module example
 * @remarks
 * The literal tag stays in this example:
 * ~~~md
 * @example This is Markdown content
 * ~~~
 * @example Actual example
 * ~~~ts
 * export const value = true;
 * ~~~
 * @returns Nothing.
 */`);

    assertEquals(
      parsed.remarks,
      "The literal tag stays in this example:\n~~~md\n@example This is Markdown content\n~~~",
    );
    assertEquals(parsed.examples, [{
      title: "Actual example",
      code: "~~~ts\nexport const value = true;\n~~~",
    }]);
  });

  it("does not close a fence on a delimiter indented by four spaces", () => {
    const parsed = parseBarrelJSDoc(`/**
 * @module example
 * @example Nested Markdown
 * ~~~md
 *     ~~~
 * @literal
 * ~~~
 * @returns Nothing.
 */`);

    assertEquals(parsed.examples, [{
      title: "Nested Markdown",
      code: "~~~md\n    ~~~\n@literal\n~~~",
    }]);
  });

  it("uses a safe Markdown code span for linked labels containing backticks", () => {
    const parsed = parseBarrelJSDoc(
      "/**\n * Uses {@link Example|C:\\path<T>`name}.\n */",
    );

    assertEquals(parsed.description, "Uses ``C:\\path<T>`name``.");
  });

  it("removes check output when generation fails", async () => {
    const sandboxRoot = await Deno.makeTempDir();
    const emptyRoot = `${sandboxRoot}/cwd`;
    const tempRoot = `${sandboxRoot}/tmp`;
    await Deno.mkdir(emptyRoot);
    await Deno.mkdir(tempRoot);
    const before = await listCheckTempDirectories(tempRoot);
    try {
      const result = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--allow-all",
          `--config=${Deno.cwd()}/deno.json`,
          `${Deno.cwd()}/scripts/docs/generate-api-reference.ts`,
          "--check",
        ],
        cwd: emptyRoot,
        env: { TMPDIR: tempRoot },
        stdout: "null",
        stderr: "piped",
      }).output();

      assertEquals(
        result.code === 0,
        false,
        "generation should fail without deno.json",
      );
      assertStringIncludes(
        new TextDecoder().decode(result.stderr),
        "deno.json",
      );
      assertEquals(
        await listCheckTempDirectories(tempRoot),
        before,
        "failed check generation must not leak its temporary output",
      );
    } finally {
      await Deno.remove(sandboxRoot, { recursive: true });
    }
  });

  it("documents alias re-exports from Deno doc reference declarations", async () => {
    const outputDir = await Deno.makeTempDir();
    try {
      const stdout = await runGenerator(outputDir);
      assertStringIncludes(stdout, "Source JSDoc coverage:");
      // The generator reports "(N missing)." — assert the line is present and
      // parses, without pinning the count (current main has 9 known gaps).
      const missingMatch = stdout.match(/\((\d+) missing\)\./);
      assertEquals(
        missingMatch !== null,
        true,
        "missing-count line should be present",
      );
      const firstSnapshot = await readGeneratedReferenceSnapshot(outputDir);
      await runGenerator(outputDir);
      assertEquals(
        await readGeneratedReferenceSnapshot(outputDir),
        firstSnapshot,
        "two consecutive generations must produce byte-identical references",
      );
      await assertGeneratedReferenceIsFormatted(outputDir);

      const sandboxReference = await Deno.readTextFile(
        `${outputDir}/veryfront/sandbox.md`,
      );
      const sandboxOptionsTable =
        sandboxReference.split("### `SandboxOptions`")[1]?.split("### ")[0] ??
          "";
      assertStringIncludes(sandboxOptionsTable, "apiUrl");
      assertStringIncludes(sandboxOptionsTable, "authToken");
      assertStringIncludes(sandboxOptionsTable, "projectReference");
      const conversationsReference = await Deno.readTextFile(
        `${outputDir}/veryfront/conversations.md`,
      );
      const conversationOptionsTable =
        conversationsReference.split("### `ConversationClientOptions`")[1]
          ?.split("### ")[0] ?? "";
      assertStringIncludes(conversationOptionsTable, "signal");

      const integrationsReference = await Deno.readTextFile(
        `${outputDir}/veryfront/integrations.md`,
      );
      const integrationsImport = integrationsReference.split("## Import")[1]
        ?.split("## ")[0] ?? "";
      assertEquals(
        integrationsImport.includes("executeRemoteIntegrationTool"),
        false,
      );
      // The short import sample is curated; every public helper must still be documented.
      assertStringIncludes(integrationsReference, "| `getConnectorNames`");
      // Deprecated APIs remain documented for existing callers.
      assertStringIncludes(
        integrationsReference,
        "| `executeRemoteIntegrationTool`",
      );

      const taskReference = await Deno.readTextFile(
        `${outputDir}/veryfront/task.md`,
      );
      const taskImport = taskReference.split("## Import")[1]?.split("## ")[0] ??
        "";
      assertEquals(taskImport.includes("deriveTaskId"), false);
      assertStringIncludes(taskImport, "runTask");

      const routerReference = await Deno.readTextFile(
        `${outputDir}/veryfront/router.md`,
      );
      const rootReference = await Deno.readTextFile(
        `${outputDir}/veryfront/index.md`,
      );
      const clientReference = await Deno.readTextFile(
        `${outputDir}/veryfront/index.client.md`,
      );
      const uiReference = await Deno.readTextFile(
        `${outputDir}/veryfront/ui.md`,
      );
      const chatReference = await Deno.readTextFile(
        `${outputDir}/veryfront/chat.md`,
      );
      const fsReference = await Deno.readTextFile(
        `${outputDir}/veryfront/fs.md`,
      );
      const agentReference = await Deno.readTextFile(
        `${outputDir}/veryfront/agent.md`,
      );
      const mcpReference = await Deno.readTextFile(
        `${outputDir}/veryfront/mcp.md`,
      );
      const securityReference = await Deno.readTextFile(
        `${outputDir}/veryfront/security.md`,
      );
      const providerReference = await Deno.readTextFile(
        `${outputDir}/veryfront/provider.md`,
      );
      const observabilityReference = await Deno.readTextFile(
        `${outputDir}/veryfront/observability.md`,
      );
      const extensionsReference = await Deno.readTextFile(
        `${outputDir}/veryfront/extensions.md`,
      );
      assertEquals(
        rootReference.includes(
          "\nConfiguration, server bootstrap, routing, data fetching, and input validation.\n\n## Import",
        ),
        false,
        "generated reference pages must not duplicate the frontmatter description as body copy",
      );
      assertEquals(
        clientReference.includes("#veryfront/"),
        false,
        "generated client reference must not expose internal import specifiers",
      );
      assertStringIncludes(fsReference, "## Runtime boundary");
      assertStringIncludes(
        fsReference,
        "uses the native process filesystem selected for Deno, Node, or Bun",
      );
      assertStringIncludes(
        fsReference,
        "does not delegate to the `runtime.get().fs` adapter",
      );
      assertMatch(
        fsReference,
        /does not add a\s+project-root sandbox, block `\.env` or other\s+secret-file names/,
      );
      assertMatch(
        fsReference,
        /Isolated Pages route `ctx\.fs` is a separate, read-only, project-confined\s+capability/,
      );
      assertStringIncludes(
        fsReference,
        'import { cwd, readTextFile, realPath, resolve } from "veryfront/fs";',
      );
      assertStringIncludes(
        fsReference,
        'import { validateLexicalPath } from "veryfront/security";',
      );
      assertEquals(
        fsReference.includes('from "veryfront/platform"'),
        false,
        "the copyable example must use only published package exports",
      );
      assertStringIncludes(
        fsReference,
        'const publicFilesDir = await realPath(resolve(cwd(), "public-data"));',
      );
      assertMatch(
        fsReference,
        /const candidate = resolve\(publicFilesDir, requestedPath\);[\s\S]*?const canonicalPath = await realPath\(candidate\);[\s\S]*?validateLexicalPath\(canonicalPath, \{[\s\S]*?baseDir: publicFilesDir/,
        "the confinement example must validate the physically resolved path",
      );
      assertStringIncludes(
        fsReference,
        "return await readTextFile(admitted.canonicalPath);",
        "the confinement example must read the admitted canonical path",
      );
      assertEquals(
        fsReference.indexOf("## Runtime boundary") <
          fsReference.indexOf("## Import"),
        true,
        "runtime boundary guidance must precede imports",
      );
      assertMatch(
        uiReference,
        /^\|\s*`AppShellProps`\s*\|\s*Props accepted by `AppShell`\.\s*\|/m,
      );
      assertMatch(
        uiReference,
        /import type \{\s*[A-Za-z][A-Za-z0-9]*(?:,\s*[A-Za-z][A-Za-z0-9]*){0,2},?\s*\} from "veryfront\/ui\/adapter";/m,
        "type-only deep exports must use a copyable type import",
      );
      for (
        const exportName of [
          "ChatInputSend",
          "ChatInputStop",
          "ChatInputVoice",
        ]
      ) {
        assertEquals(
          chatReference.match(
            new RegExp("^\\|\\s*`" + exportName + "`\\s*\\|", "gm"),
          )?.length,
          1,
          `${exportName} must appear once in the exports table`,
        );
      }
      assertEquals(
        agentReference.match(/^\|\s*`createAgUiHandler`\s*\|/gm)?.length,
        1,
        "createAgUiHandler must appear once in the exports table",
      );
      assertEquals(
        uiReference.match(
          /^\|\s*`ToggleGroupParts`\s*\|[^\n]*data-state="on"\\\|"off"[^\n]*\|/gm,
        )?.length,
        2,
        "ToggleGroupParts descriptions must escape table delimiters",
      );
      assertMatch(
        mcpReference,
        /^\|\s*`formatSSEPrimingEvent`\s*\|\s*Format an SSE priming event\.\s*\|/m,
      );
      assertMatch(
        routerReference,
        /^\|\s*Name\s*\|\s*Description\s*\|\s*Source\s*\|$/m,
      );
      assertMatch(
        securityReference,
        /^\|\s*`CORSConfig`\s*\|[^\n]*\|\s*\[source\]\(https:\/\/github\.com\/veryfront\/veryfront-code\/blob\/main\/src\/security\/http\/middleware\/types\.ts\)\s*\|$/m,
        "first-line declarations must keep a file source link",
      );
      assertMatch(
        providerReference,
        /^\|\s*`ModelRuntime`\s*\|[^\n]*\|\s*\[source\]\(https:\/\/github\.com\/veryfront\/veryfront-code\/blob\/main\/src\/provider\/types\.ts\)\s*\|$/m,
        "declarations below the first line must keep a stable file source link",
      );
      assertMatch(
        observabilityReference,
        /^\|\s*`getTraceContext`\s*\|\s*Return the active trace context, if available\.\s*\|\s*\[source\]\(https:\/\/github\.com\/veryfront\/veryfront-code\/blob\/main\/src\/observability\/tracing\/public-active-span\.ts\)/m,
      );
      assertMatch(
        observabilityReference,
        /^\|\s*`setActiveSpanAttributes`\s*\|\s*Add sanitized attributes to the active span, if available\.\s*\|\s*\[source\]\(https:\/\/github\.com\/veryfront\/veryfront-code\/blob\/main\/src\/observability\/tracing\/public-active-span\.ts\)/m,
      );
      assertMatch(
        extensionsReference,
        /^\|\s*`ProjectTraceProviderOptions`\s*\|\s*Options passed by Veryfront when an extension creates a project trace provider\.\s*\|\s*\[source\]\(https:\/\/github\.com\/veryfront\/veryfront-code\/blob\/main\/src\/extensions\/observability\/tracing-exporter\.ts\)/m,
      );
      for (
        const internalPhrase of [
          "platform context outside project execution",
          "internal platform span",
          "Runtime-owned resource identity",
          "guarded transport",
        ]
      ) {
        assertEquals(
          observabilityReference.includes(internalPhrase) ||
            extensionsReference.includes(internalPhrase),
          false,
          `generated observability references must not expose ${internalPhrase}`,
        );
      }
      // Alias re-exports must resolve to their target's JSDoc description and a
      // source link. Assert the stable leading phrase + link rather than pinning
      // the full prose, which evolves with the JSDoc.
      assertMatch(
        routerReference,
        /^\|\s*`RouterProvider`\s*\|\s*Provides the router context[^|]*\|\s*\[source\]\(https:\/\/github\.com\/veryfront\/veryfront-code\/blob\/main\/src\/react\/runtime\/core\.ts\)/m,
      );
      assertMatch(
        routerReference,
        /^\|\s*`RouterProvider`\s*\|\s*Provides the router context\. `pathname`\/`query` track the live URL through the shared navigation store's `useSyncExternalStore` surface;/m,
      );
      assertMatch(
        routerReference,
        /^\|\s*`useRouter`\s*\|\s*Reads the router context[^|]*\|\s*\[source\]\(https:\/\/github\.com\/veryfront\/veryfront-code\/blob\/main\/src\/react\/runtime\/core\.ts\)/m,
      );
      assertMatch(
        routerReference,
        /^\|\s*`useRouter`\s*\|\s*Reads the router context: `pathname`, `query`, `params`, and the navigation actions\./m,
      );

      const localHomePrefix = "/" + "Users/";
      assertEquals(
        routerReference.includes(localHomePrefix),
        false,
        "generated source links must not expose local filesystem paths",
      );

      const serverReference = await Deno.readTextFile(
        `${outputDir}/veryfront/server.md`,
      );
      assertEquals(
        serverReference.includes("veryfront/server/http-runtime"),
        false,
        "the image-owned executor entrypoint is not an application API",
      );
      assertEquals(
        serverReference.includes("veryfront/server/http-broker"),
        false,
      );
      assertEquals(
        agentReference.includes("veryfront/agent/executor-runtime"),
        false,
      );
      assertEquals(agentReference.includes("ExecutorHttpRuntime"), false);
      assertStringIncludes(serverReference, "createVeryfrontServer");
      assertStringIncludes(agentReference, "AgentRuntime");
      assertEquals(
        agentReference.includes("serverResolvedResumeToolCall"),
        false,
      );
      assertEquals(
        agentReference.includes("serverResolvedToolExposureCheckpoint"),
        false,
      );
      assertStringIncludes(agentReference, "### `ParsedHostedChatRequest`");
      assertStringIncludes(agentReference, "`agentId`");
      assertStringIncludes(agentReference, "`forwardedProps`");
      const runEventsReference = await Deno.readTextFile(
        `${outputDir}/veryfront/run-events.md`,
      );
      assertStringIncludes(
        runEventsReference,
        "getAgentRunDetachedAcceptedPayloadSchema",
      );
      assertStringIncludes(
        runEventsReference,
        'description: "The typed run event contract the Veryfront API publishes."\n',
      );
      assertStringIncludes(
        runEventsReference,
        '```ts title="run-event-validator.ts"',
      );
      assertStringIncludes(
        runEventsReference,
        '```ts title="run-event-catalog.ts"',
      );
      assertStringIncludes(
        runEventsReference,
        '```ts title="read-run-events.ts"',
      );
      assertStringIncludes(
        runEventsReference,
        'if (!tryResolve("SchemaValidator"))',
      );
      assertStringIncludes(
        runEventsReference,
        "Viewer events expose only the `type` discriminator.",
      );
      assertEquals(
        runEventsReference.includes("fall back to the raw payload"),
        false,
      );
      assertEquals(
        serverReference.includes("veryfront/server/http-"),
        false,
        "internal entry points must stay out of the public reference",
      );
      assertStringIncludes(
        serverReference,
        "**Beta:** this import path can change in a minor release.",
      );
      assertMatch(serverReference, /^---\n[^]*?^status: beta\n---$/m);
      assertMatch(agentReference, /^---\n[^]*?^status: stable\n---$/m);
      const platformReference = await Deno.readTextFile(
        `${outputDir}/veryfront/platform.md`,
      );
      assertStringIncludes(platformReference, "veryfront/platform/env");
      assertMatch(platformReference, /^status: stable$/m);
      const packageConfig = JSON.parse(
        await Deno.readTextFile(new URL("../../deno.json", import.meta.url)),
      );
      assertEquals(
        packageConfig.exports["./server/http-runtime"],
        "./src/server/isolated-http/application-runtime.ts",
        "executor bootstraps must retain their package entrypoint",
      );
      assertEquals(
        packageConfig.exports["./server/http-broker"],
        "./src/server/isolated-http/index.ts",
      );
      assertEquals(
        packageConfig.exports["./agent/executor-runtime"],
        "./src/agent/hosted/executor-runtime-entrypoint.ts",
      );
      assertEquals(
        serverReference.match(/### Composable service server/g)?.length,
        1,
        "barrel examples must be rendered once",
      );

      const middlewareReference = await Deno.readTextFile(
        `${outputDir}/veryfront/middleware.md`,
      );
      assertStringIncludes(
        middlewareReference,
        "Register a cleanup callback that runs once per request after each `execute()`/`handle()` response body closes, is canceled, or errors.",
      );
      assertStringIncludes(
        middlewareReference,
        "Bodyless, locked, or already-read responses and handler/middleware exceptions clean up before the call resolves.",
      );
      assertStringIncludes(
        middlewareReference,
        "Drain and discard all registered teardown callbacks. Unlike the per-request cleanup run by `execute()` / `handle()`, this clears callbacks so they never run again.",
      );
      assertStringIncludes(
        middlewareReference,
        "### `MemoryRateLimitStoreOptions`",
        "generated middleware reference must retain the public memory-store options table",
      );
      const memoryStoreSectionStart = middlewareReference.indexOf(
        "### `MemoryRateLimitStoreOptions`",
      );
      const memoryStoreSectionEnd = middlewareReference.indexOf(
        "\n### ",
        memoryStoreSectionStart + 1,
      );
      const memoryStoreSection = middlewareReference.slice(
        memoryStoreSectionStart,
        memoryStoreSectionEnd === -1 ? undefined : memoryStoreSectionEnd,
      );
      assertStringIncludes(
        memoryStoreSection,
        "`maxEntries?`",
        "generated memory-store capacity documentation must retain the maxEntries option row",
      );
      assertMatch(
        memoryStoreSection,
        /\[source\]\([^\n)]*src\/middleware\/builtin\/security\/rate-limit\.ts\)/,
        "generated memory-store capacity documentation must retain its source link",
      );
      assertEquals(
        middlewareReference.includes("after the response is sent"),
        false,
        "generated middleware docs must not use the old one-shot teardown timing",
      );
      assertEquals(
        middlewareReference.includes("Run all registered teardown callbacks"),
        false,
        "generated middleware docs must not describe teardown as the per-request cleanup path",
      );
      assertEquals(
        middlewareReference.includes("produces its response"),
        false,
        "generated middleware docs must not describe cleanup as response-production timing",
      );

      const cliReference = await Deno.readTextFile(
        `${outputDir}/veryfront/cli.md`,
      );
      assertEquals(
        cliReference.includes("`getArgs`"),
        false,
        "generated reference pages must not include private declarations",
      );
      assertStringIncludes(
        cliReference,
        "## Commands",
      );
      assertMatch(
        cliReference,
        /^\|\s*`veryfront dev`\s*\|/m,
      );
      assertMatch(
        cliReference,
        /^\|\s*`veryfront mcp`\s*\|/m,
      );
      assertStringIncludes(
        cliReference,
        "### Development",
      );
      assertStringIncludes(
        cliReference,
        "### AI & Automation",
      );
      // whoami checks an API key against /projects; /me is session-only.
      assertStringIncludes(
        cliReference,
        "`veryfront whoami` validates an API key by listing projects (`GET /projects`), because the current user endpoint (`GET /me`) accepts only sign-in sessions.",
      );

      for await (const entry of Deno.readDir(`${outputDir}/veryfront`)) {
        if (!entry.isFile || !entry.name.endsWith(".md")) continue;
        const markdown = await Deno.readTextFile(
          `${outputDir}/veryfront/${entry.name}`,
        );
        try {
          await compile(markdown);
        } catch (error) {
          throw new Error(`${entry.name} must compile as MDX`, {
            cause: error,
          });
        }
        for (const line of markdown.split("\n")) {
          const description =
            line.match(/^\|\s*`[^`]+`\s*\|\s*([^|]*?)\s*\|/)?.[1] ?? "";
          if (!description) continue;
          for (
            const badPhrase of [
              "Constant for ",
              "Function for ",
              "Handle ",
              "Interface for ",
              "Returns whether ",
              "Type alias for ",
            ]
          ) {
            assertEquals(
              description.includes(badPhrase),
              false,
              `${entry.name} must not contain placeholder JSDoc phrase ${badPhrase}`,
            );
          }
          for (
            const badPhrase of [
              " a feature is enabled",
              " a part carries",
              "ctaprops",
              "internals value",
              "mcpregistry",
              "mcpstats",
              "open ai",
              "otlpwith",
              "rscenabled",
            ]
          ) {
            assertEquals(
              description.toLowerCase().includes(badPhrase),
              false,
              `${entry.name} must not contain placeholder JSDoc phrase ${badPhrase}`,
            );
          }
        }
        assertEquals(
          /#L\d+\b/.test(markdown),
          false,
          `${entry.name} must not contain absolute source line anchors`,
        );
        assertEquals(
          markdown.includes("{@"),
          false,
          `${entry.name} must not contain raw inline JSDoc tags`,
        );
      }
    } finally {
      await Deno.remove(outputDir, { recursive: true });
    }
  });
});
