/**
 * Regression: a freshly scaffolded project must complete a release asset build
 * with the extension set it actually ships with.
 *
 * `npm create veryfront@latest` scaffolds a project that composes no
 * `CSSOptimizationEngine`. That contract lives only in
 * `@veryfront/ext-css-lightning`, which `first-party-defaults.ts` marks
 * `selection: "explicit"`. CSS *optimisation* is optional; CSS *generation*
 * (`ext-css-tailwind`) and bundling (`ext-bundler-esbuild`) are builtin. A
 * release that ships unminified CSS is valid: the asset is content-hashed and
 * its `cssPipelineIdentity` records `unminified`, so no cache can serve a
 * stale minified entry in its place.
 *
 * This suite therefore composes only builtins a real install has, and asserts
 * before every build that no `CSSOptimizationEngine` is registered, so it
 * cannot quietly start testing a configuration no user runs. That is exactly
 * how the bug escaped: `css-processor-setup.ts` used to register a stub
 * optimiser for every importing suite, so `css-compile.test.ts` and
 * `build-executor.test.ts` stayed green across 100+ steps while every deploy
 * failed with:
 *
 *   Missing extension for contract "CSSOptimizationEngine"
 *
 * Verified by mutation: re-arming the strict `resolve()` in
 * `acquireCSSGenerationSession` fails all seven scaffolds here and leaves
 * those two suites green.
 *
 * @module release-assets/scaffolded-project-build.test
 */

import "#veryfront/schemas/_test-setup.ts";
import "../transforms/plugins/__tests__/code-parser-setup.ts";

import {
  assert,
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import {
  register as registerContract,
  tryResolve as tryResolveContract,
  unregister as unregisterContract,
} from "#veryfront/extensions/contracts.ts";
import { CSSOptimizationEngineName } from "#veryfront/extensions/css/index.ts";
import { FIRST_PARTY_EXTENSION_POLICIES } from "#veryfront/extensions/first-party-defaults.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { hasUseClientDirective } from "#veryfront/rendering/rsc/page-island.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { readTextFile } from "#veryfront/testing/deno-compat.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import type { CodeParser } from "#veryfront/extensions/parser/index.ts";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { transformToESM } from "#veryfront/transforms/pipeline/index.ts";
import type { ExtensionFactory } from "#veryfront/extensions/types.ts";
import extTailwindFactory from "../../extensions/ext-css-tailwind/src/index.ts";
import extContentMdxFactory from "../../extensions/ext-content-mdx/src/index.ts";
import { getTemplate } from "../../templates/index.ts";
import { STARTER_TEMPLATE_NAMES } from "../../templates/types.ts";
import { createCompileProjectCss } from "./css-compile.ts";
import { type ReleaseAssetBuildClient, runReleaseAssetBuild } from "./build-executor.ts";
import { parseReleaseAssetManifest, type ReleaseAssetEntry } from "./manifest-schema.ts";

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * Builtin-deferred providers the standard npm distribution ships, so a
 * scaffolded project has them without composing anything. Both are
 * `selection: "builtin-deferred", rootNpm: true` in `first-party-defaults.ts`;
 * the guard test below pins that, so this list cannot drift into fiction.
 */
const BUILTIN_SCAFFOLD_EXTENSIONS: ReadonlyArray<[string, ExtensionFactory]> = [
  ["ext-css-tailwind", extTailwindFactory as ExtensionFactory],
  ["ext-content-mdx", extContentMdxFactory as ExtensionFactory],
];

/**
 * Compose exactly what a default `npm create veryfront` project composes:
 * the builtin providers above, and no optimiser.
 */
async function composeProductionExtensions(): Promise<void> {
  for (const [, factory] of BUILTIN_SCAFFOLD_EXTENSIONS) {
    const ext = factory();
    await ext.setup?.(
      {
        config: {},
        logger: noopLogger,
        provide: (name: string, impl: unknown) => registerContract(name, impl),
        get: () => undefined,
        resolve: () => {
          throw new Error("resolve not used in setup");
        },
      } as never,
    );
  }
  // Defeat any optimiser a previously-loaded module registered globally.
  unregisterContract(CSSOptimizationEngineName);
}

/** Reads the files the executor materialized into its own temp dir. */
const fsAdapter = {
  fs: { readFile: (path: string): Promise<string> => readTextFile(path) },
} as unknown as RuntimeAdapter;

/**
 * Utility class names this scaffold's own markup asks for.
 *
 * The compiled stylesheet must contain a rule the scaffold actually requested,
 * not merely something a framework dependency contributed. A hard-coded list
 * cannot express that: `ai-agent`, for instance, styles its shell with only
 * `h-screen`, so a fixed set of utilities would silently pass on CSS that came
 * from somewhere else. Reading the markup keeps the assertion tied to the
 * template and lets templates change without weakening it.
 *
 * Deliberately narrow: only tokens matching `/^[a-z][a-z0-9-]*$/`. That leaves
 * out variants (`hover:`), arbitrary values (`w-[3px]`), slashes
 * (`bg-black/50`), negative utilities (`-mt-4`) and anything leading with a
 * digit, all of which compile to escaped or prefixed selectors. Matching those
 * is a CSS-escaping exercise this check does not need to take on, and every
 * starter declares plain utilities without them.
 */
function scaffoldUtilityClasses(
  files: ReadonlyArray<{ path: string; content: string }>,
): string[] {
  const found = new Set<string>();
  for (const file of files) {
    if (!/\.(tsx|jsx)$/.test(file.path)) continue;
    for (const match of file.content.matchAll(/className="([^"]+)"/g)) {
      for (const token of match[1]!.split(/\s+/)) {
        if (/^[a-z][a-z0-9-]*$/.test(token)) found.add(token);
      }
    }
  }
  return [...found];
}

interface Recorded {
  uploads: Array<{ hash: string; contentType: string; bytes: Uint8Array }>;
  manifest: unknown;
  states: Array<{ state: string; error?: string }>;
}

function makeClient(
  files: Array<{ path: string; content: string }>,
  rec: Recorded,
  projectScope: string,
): ReleaseAssetBuildClient {
  return {
    beginReleaseAssetManifestBuild: () =>
      Promise.resolve({ id: "b1", manifest_version: 1, state: "building" }),
    listAllReleaseFiles: () => Promise.resolve(files),
    uploadReleaseAsset: (_v, hash, contentType, bytes) => {
      rec.uploads.push({ hash, contentType, bytes });
      return Promise.resolve({ stored: true, existed: false });
    },
    putReleaseAssetManifest: (_v, manifest) => {
      rec.manifest = manifest;
      return Promise.resolve({ state: "ready", manifest_version: 1 });
    },
    reportReleaseAssetManifestState: (_v, state, error) => {
      rec.states.push({ state, error });
      return Promise.resolve(undefined);
    },
    // The real production compiler, not a stub. This is the seam that failed.
    compileProjectCss: createCompileProjectCss({ projectScope }),
  };
}

describe("release assets: scaffolded project build", () => {
  const tempDirs: string[] = [];

  beforeAll(async () => {
    await composeProductionExtensions();
  });

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await Deno.remove(dir, { recursive: true }).catch(() => undefined);
    }
  });

  afterAll(async () => {
    await stopEsbuild();
  });

  async function tmp(): Promise<string> {
    const dir = await Deno.makeTempDir({ prefix: "vf-scaffold-release-" });
    tempDirs.push(dir);
    return dir;
  }

  it("keeps CSS optimisation an opt-in extension, so the default project has none", () => {
    // Guard: if ext-css-lightning ever becomes builtin, the suite below stops
    // reproducing the shipped configuration and must be revisited rather than
    // silently passing for the wrong reason.
    const lightning = FIRST_PARTY_EXTENSION_POLICIES.find(
      (policy) => policy.name === "ext-css-lightning",
    );
    assertExists(lightning);
    assertEquals(lightning.selection, "explicit");
    assertEquals(lightning.rootNpm, false);

    // The converse: everything this suite composes really is a builtin a
    // scaffolded project gets for free. If one of these ever becomes
    // "explicit", composing it here would fake a capability production lacks.
    for (const [name] of BUILTIN_SCAFFOLD_EXTENSIONS) {
      const policy = FIRST_PARTY_EXTENSION_POLICIES.find((entry) => entry.name === name);
      assertExists(policy, `${name} is not a known first-party extension`);
      assertEquals(policy.selection, "builtin-deferred", `${name} must be builtin`);
      assertEquals(policy.rootNpm, true, `${name} must ship in the root npm package`);
    }

    assertEquals(
      tryResolveContract(CSSOptimizationEngineName),
      undefined,
      "a scaffolded project composes no CSSOptimizationEngine",
    );
  });

  type ToolValidationCase = readonly [
    name: string,
    files: readonly { path: string; content: string }[],
    failed: boolean,
    config?: VeryfrontConfig,
  ];
  for (
    const [name, toolFiles, failed, config] of [
      ["missing tool import", [{
        path: "tools/search.ts",
        content: 'import { search } from "./missing"; export default search;',
      }], true],
      [
        "tool syntax error",
        [{ path: "tools/search.ts", content: "export const search = ;" }],
        true,
      ],
      ["transitive tool import", [
        {
          path: "tools/search.ts",
          content: 'export { search as default } from "../server/search.ts";',
        },
        {
          path: "server/search.ts",
          content: 'import { search } from "./missing"; export { search };',
        },
      ], true],
      ...["mts", "cts", "cjs"].flatMap((extension): ToolValidationCase[] =>
        [
          [`valid ${extension} tool helper`, [
            {
              path: "tools/search.ts",
              content: `import "../server/helper.${extension}"; export default {};`,
            },
            {
              path: `server/helper.${extension}`,
              content: extension === "cjs"
                ? 'const marker = "server-only-tool-marker";'
                : 'const marker: string = "server-only-tool-marker";',
            },
          ], false],
          [`missing transitive ${extension} helper`, [
            {
              path: "tools/search.ts",
              content: `import "../server/helper.${extension}"; export default {};`,
            },
            { path: `server/helper.${extension}`, content: 'require("./missing");' },
          ], true],
          [`invalid ${extension} helper syntax`, [
            {
              path: "tools/search.ts",
              content: `import "../server/helper.${extension}"; export default {};`,
            },
            { path: `server/helper.${extension}`, content: "const marker = ;" },
          ], true],
        ] as const
      ),
      ...["@/server/helper.mts", "/server/helper.mts"].map((specifier) =>
        [
          `valid aliased helper ${specifier}`,
          [
            { path: "tools/search.ts", content: `import "${specifier}"; export default {};` },
            {
              path: "server/helper.mts",
              content: 'export const marker = "server-only-tool-marker";',
            },
          ],
          false,
        ] as const
      ),
      [
        "absolute discovery root",
        [{ path: "tools/search.ts", content: 'import "./missing";' }],
        true,
        { ai: { tools: { discovery: { paths: ["/tools/"] } } } },
      ],
      [
        "absolute agent root",
        [
          { path: "custom/helper/AGENT.md", content: "# Helper" },
          { path: "custom/helper/tools/search.ts", content: 'import "./missing";' },
        ],
        true,
        { ai: { agents: { discovery: { paths: ["/custom"] } } } },
      ],
      ["JSON import without an attribute", [
        {
          path: "tools/search.ts",
          content: 'import data from "./data.json"; export default data;',
        },
        { path: "tools/data.json", content: '{"value":42}' },
      ], true],
      ["JSON import with an attribute", [
        {
          path: "tools/search.ts",
          content: 'import data from "./data.json" with { type: "json" }; export default data;',
        },
        { path: "tools/data.json", content: '{"value":42}' },
      ], false],
      ["tool folder without directory agent", [{
        path: "agents/helper/tools/wip.ts",
        content: 'import "./missing";',
      }], false],
      ["broken test file in tool root", [{
        path: "tools/search.test.ts",
        content: 'import "./missing";',
      }], true],
      ["nested non-tool folder", [{ path: "agents/helper/AGENT.md", content: "# Helper" }, {
        path: "agents/helper/lib/tools/wip.ts",
        content: 'import "./missing";',
      }], false],
      ["valid server-only tool", [
        {
          path: "tools/search.ts",
          content: 'export { search as default } from "../server/search.ts";',
        },
        {
          path: "server/search.ts",
          content: 'export const search = () => "server-only-tool-marker";',
        },
      ], false],
      [
        "custom tool discovery",
        [{ path: "custom-tools/search.ts", content: 'import "./missing";' }],
        true,
        { ai: { tools: { discovery: { paths: ["custom-tools"] } } } },
      ],
      [
        "disabled tool discovery",
        [{ path: "tools/search.ts", content: "export const search = ;" }],
        false,
        { ai: { tools: { discovery: { enabled: false } } } },
      ],
      ["colocated agent tool", [{ path: "agents/helper/AGENT.md", content: "# Helper" }, {
        path: "agents/helper/tools/search.ts",
        content: 'import "./missing";',
      }], true],
      ["type-only missing import", [{
        path: "tools/search.ts",
        content: 'import type { Missing } from "./missing"; export const search = () => "ok";',
      }], false],
      ["dynamic runtime import", [{
        path: "tools/search.ts",
        content: "export const search = (path: string) => import(path);",
      }], false],
    ] as const
  ) {
    it(`validates ${name} before publishing release assets`, async () => {
      const files = await getTemplate("minimal");
      assertExists(files);
      const rec: Recorded = { uploads: [], manifest: null, states: [] };
      const result = await runReleaseAssetBuild({
        projectReference: "tool-export-repro",
        projectId: "proj-uuid",
        releaseId: "rel-uuid",
        releaseVersion: 1,
        releaseVersionRef: "rel-uuid",
        adapter: fsAdapter,
        dependencyMode: "source",
        loadConfig: () =>
          Promise.resolve({ experimental: { rsc: true }, ...config } as VeryfrontConfig),
        client: makeClient(
          [...files.filter((file) => !file.path.endsWith(".svg")), ...toolFiles],
          rec,
          "tool-export-repro",
        ),
        transform: (source, sourceFile, projectDir, adapter, options) =>
          transformToESM(source, sourceFile, projectDir, adapter, options),
      }, await tmp());
      assertEquals(result.success, !failed, result.error);
      if (failed) {
        assertEquals(result.state, "failed");
        assert(result.error?.includes("Tool build failed:"), result.error);
        if (name === "JSON import without an attribute") {
          assert(
            result.error?.includes('JSON imports require with { type: "json" }'),
            result.error,
          );
          assert(result.error?.includes("./data.json"), result.error);
        }
        if (name === "missing tool import") {
          assert(result.error?.includes("tools/search.ts: cannot find './missing'"), result.error);
        }
        if (name === "tool syntax error") {
          assert(result.error?.includes("tools/search.ts: invalid module syntax"), result.error);
        }
        if (name.startsWith("missing transitive") || name.startsWith("invalid ")) {
          assert(result.error?.includes("server/helper."), result.error);
          assert(
            result.error?.includes(
              name.startsWith("invalid ") ? "invalid module syntax" : "./missing",
            ),
            result.error,
          );
        }
        assertEquals(rec.manifest, null);
        assertEquals(rec.uploads.length, 0);
        assertEquals(rec.states.map(({ state }) => state), ["failed"]);
      } else {
        assertEquals(result.state, "ready");
        assert(!JSON.stringify(rec.manifest).includes("tools/search.ts"));
        assert(
          rec.uploads.every(({ bytes }) =>
            !new TextDecoder().decode(bytes).includes("server-only-tool-marker")
          ),
        );
      }
    });
  }

  async function buildWithTool(
    content: string,
    helpers: Array<{ path: string; content: string }> = [],
  ) {
    const rec: Recorded = { uploads: [], manifest: null, states: [] };
    const logs: LogEntry[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => logs.push(entry));
    try {
      const result = await runReleaseAssetBuild({
        projectReference: "tool-error-report",
        projectId: "proj-uuid",
        releaseId: "rel-uuid",
        releaseVersion: 1,
        releaseVersionRef: "rel-uuid",
        adapter: fsAdapter,
        dependencyMode: "source",
        loadConfig: () => Promise.resolve({} as VeryfrontConfig),
        client: makeClient(
          [{ path: "tools/search.ts", content }, ...helpers],
          rec,
          "tool-error-report",
        ),
        transform: (source) => Promise.resolve(source),
      }, await tmp());
      return {
        result,
        rec,
        logs,
        validationLogs: logs.filter((entry) =>
          entry.message === "Tool validation failed during release asset build"
        ),
      };
    } finally {
      unsubscribe();
    }
  }

  it("reports a parser failure as an internal error and logs the original", async () => {
    const parser = tryResolveContract<CodeParser>("CodeParser");
    assertExists(parser);
    registerContract("CodeParser", {
      findStaticCommonJsImports: () => Promise.reject(new Error("parser backend unavailable")),
    });
    try {
      const { result, rec, validationLogs } = await buildWithTool("export const x = 1;");
      const message = "Tool build failed: tools/search.ts: internal build error";
      assertEquals(result.success, false);
      assertEquals(result.error, message);
      assertEquals(rec.states, [{ state: "failed", error: message }]);
      assertEquals(rec.uploads.length, 0);
      assertEquals(validationLogs.length, 1);
      assertEquals(validationLogs[0]!.level, "error");
      const logged = JSON.stringify(validationLogs[0]);
      assert(logged.includes("parser backend unavailable"), logged);
      assert(logged.includes("tools/search.ts"), logged);
    } finally {
      registerContract("CodeParser", parser);
    }
  });

  for (
    const [name, content] of [
      ["an unexpected token", "export const search = ;"],
      ["an unterminated string beside an assert clause", 'const assert = "open;\nexport {};'],
      ["unbalanced braces beside an assert clause", "function assert() {{ export default 1;"],
      ["a duplicate declaration", "const a = 1; const a = 2; export default a;"],
      [
        "a declaration that repeats an import",
        'import { tool } from "veryfront/tool"; function tool() {} export default 1;',
      ],
      ["a duplicate type declaration", "type A = 1; type A = 2; export default 1 as A;"],
    ] as const
  ) {
    it(`keeps the syntax message for ${name}`, async () => {
      const { result, validationLogs } = await buildWithTool(content);
      assertEquals(
        result.error,
        "Tool build failed: tools/search.ts: invalid module syntax",
        JSON.stringify(validationLogs),
      );
      assertEquals(validationLogs, []);
    });
  }

  it("does not log source text quoted by a syntax error", async () => {
    const { result, logs } = await buildWithTool(
      'export default call("value" "private-source-marker");',
    );
    assertEquals(result.error, "Tool build failed: tools/search.ts: invalid module syntax");
    assert(!JSON.stringify(logs).includes("private-source-marker"), JSON.stringify(logs));
  });

  for (
    const [name, content] of [
      ["an unclosed tag", "# Title\n\n<Card>\n"],
      ["a broken expression", "{ a b }\n"],
      ["broken frontmatter", "---\na: [\n---\n# Title\n"],
    ] as const
  ) {
    it(`keeps the syntax message for an MDX helper with ${name}`, async () => {
      const { result, validationLogs } = await buildWithTool(
        'import Doc from "../server/doc.mdx"; export default Doc;',
        [{ path: "server/doc.mdx", content }],
      );
      assertEquals(
        result.error,
        "Tool build failed: server/doc.mdx: invalid module syntax",
        JSON.stringify(validationLogs),
      );
    });
  }

  for (const templateName of STARTER_TEMPLATE_NAMES) {
    it(`builds release assets for the ${templateName} scaffold without an optimiser`, async () => {
      assertEquals(
        tryResolveContract(CSSOptimizationEngineName),
        undefined,
        "test must run with no CSSOptimizationEngine composed",
      );

      const files = await getTemplate(templateName);
      assertExists(files, `template ${templateName} was not found`);
      const sources = files.filter((file) => !file.path.endsWith(".svg"));

      const rec: Recorded = { uploads: [], manifest: null, states: [] };
      const result = await runReleaseAssetBuild({
        projectReference: `scaffold-${templateName}`,
        projectId: "proj-uuid",
        releaseId: "rel-uuid",
        releaseVersion: 1,
        releaseVersionRef: "rel-uuid",
        adapter: fsAdapter,
        dependencyMode: "source",
        // Exercise App Router's server/client release boundary independently
        // of the host process's experimental feature environment.
        loadConfig: () => Promise.resolve({ experimental: { rsc: true } } as VeryfrontConfig),
        client: makeClient(sources, rec, `scaffold-${templateName}`),
        // The real browser transform the hosted runtime injects. A passthrough
        // stub would leave TSX unparseable and turn every module into an
        // import-parse gap, which is precisely the kind of unrealistic fixture
        // that let this bug reach production.
        transform: (source, sourceFile, projectDir, adapter, options) =>
          transformToESM(source, sourceFile, projectDir, adapter, {
            projectId: options.projectId,
            dev: options.dev,
            ssr: options.ssr,
            reactVersion: options.reactVersion,
            moduleServerUrl: options.moduleServerUrl,
          }),
      }, await tmp());

      assertEquals(
        result.error,
        undefined,
        `${templateName} release asset build reported: ${result.error}`,
      );
      assertEquals(result.success, true);
      assertEquals(result.state, "ready");
      assertEquals(rec.states.map(({ state }) => state), []);

      // Project pages are served with `script-src 'self' 'nonce-...'
      // https://esm.sh` — no 'unsafe-eval'. A published JS asset containing
      // `new Function` throws EvalError in the browser and kills hydration
      // before first paint, leaving the page on its skeleton loaders.
      //
      // This asserts the shipped bytes, not the import graph, because the
      // build succeeds either way: before the fix these scaffolds published
      // platform/compat/dynamic-import.ts as its own chunk and every test here
      // still passed.
      //
      // Browser JS only exists where the scaffold crosses the client boundary.
      // A fully server-rendered template (`minimal`) must publish zero JS
      // assets now that App Router server modules stay out of release assets;
      // publishing any would regress that confidentiality boundary.
      const declaresClientBoundary = sources.some(({ path, content }) =>
        hasUseClientDirective(content, path)
      );
      const jsUploads = rec.uploads.filter((upload) => upload.contentType.includes("javascript"));
      if (declaresClientBoundary) {
        assert(
          jsUploads.length > 0,
          `${templateName} published no JS assets, so the new Function guard would pass vacuously`,
        );
      } else {
        assertEquals(
          jsUploads.map((upload) => upload.hash),
          [],
          `${templateName} is fully server-rendered and must not publish JS release assets`,
        );
      }
      const evalOffenders = jsUploads
        .filter((upload) => /\bnew Function\s*\(/.test(new TextDecoder().decode(upload.bytes)));
      assertEquals(
        evalOffenders.map((upload) => upload.hash),
        [],
        `${templateName} published JS assets containing new Function, which the page CSP ` +
          `blocks at runtime: ${
            evalOffenders
              .map((upload) => new TextDecoder().decode(upload.bytes).slice(0, 120))
              .join(" | ")
          }`,
      );

      const manifest = parseReleaseAssetManifest(rec.manifest);
      assertExists(manifest);
      if (declaresClientBoundary) {
        assert(
          Object.keys(manifest.modules).length > 0,
          `${templateName} manifest must list browser modules`,
        );
      } else {
        assertEquals(
          Object.keys(manifest.modules),
          [],
          `${templateName} has no client modules, so its manifest must list none`,
        );
      }
      assertEquals(
        manifest.css.length,
        1,
        `${templateName} must publish exactly one CSS asset`,
      );

      // The published CSS must be real compiled output for this scaffold's own
      // markup, not an empty or placeholder stylesheet. Every starter template
      // styles its shell with Tailwind utilities, so a utility rule must
      // survive to the uploaded asset.
      const cssUpload = rec.uploads.find((upload) => upload.contentType === "text/css");
      assertExists(cssUpload, "expected a text/css asset upload");
      const css = new TextDecoder().decode(cssUpload.bytes);
      assert(css.length > 0, "published CSS must not be empty");
      const utilities = scaffoldUtilityClasses(sources);
      assert(
        utilities.length > 0,
        `${templateName} markup declares no plain utility classes to check`,
      );
      assert(
        utilities.some((utility) => new RegExp(`\\.${utility}(?![\\w-])`).test(css)),
        `expected a utility from ${templateName}'s own markup in the compiled CSS; ` +
          `looked for ${utilities.slice(0, 12).join(", ")}`,
      );
      assertEquals(
        manifest.css[0]?.size,
        cssUpload.bytes.byteLength,
        "manifest CSS size must match the uploaded asset",
      );
    });
  }

  it("resolves project imports from the materialized release instead of the remote adapter", async () => {
    const outsideDir = await tmp();
    const outsidePath = `${outsideDir}/outside-project.ts`;
    await Deno.writeTextFile(outsidePath, 'export const outside = "must-not-be-read";');
    const sources = [
      {
        path: "pages/index.mdx",
        content: 'import { Card } from "@/components/Card"\n\n<Card />',
      },
      {
        path: "components/Card.tsx",
        content: 'export function Card() { return <div className="p-4">ready</div>; }',
      },
      {
        path: "package.json",
        content: JSON.stringify({ dependencies: { react: "19.2.4", "react-dom": "19.2.4" } }),
      },
    ];
    const remoteReads: string[] = [];
    const remoteAdapter = {
      ...fsAdapter,
      fs: {
        ...fsAdapter.fs,
        readFile(path: string): Promise<string> {
          remoteReads.push(path);
          return Promise.reject(new Error(`Unexpected remote release read: ${path}`));
        },
      },
    } as RuntimeAdapter;
    const rec: Recorded = { uploads: [], manifest: null, states: [] };
    let escapedRead = false;

    const result = await runReleaseAssetBuild({
      projectReference: "remote-project",
      projectId: "proj-uuid",
      releaseId: "rel-uuid",
      releaseVersion: 1,
      releaseVersionRef: "rel-uuid",
      adapter: remoteAdapter,
      dependencyMode: "source",
      loadConfig: () => Promise.resolve({ experimental: { rsc: true } } as VeryfrontConfig),
      client: makeClient(sources, rec, "remote-project"),
      transform: async (source, sourceFile, projectDir, adapter, options) => {
        try {
          escapedRead ||= (await adapter.fs.readFile(outsidePath)).includes("must-not-be-read");
        } catch {
          // The materialized adapter must reject paths outside this release.
        }
        return await transformToESM(source, sourceFile, projectDir, adapter, {
          projectId: options.projectId,
          dev: options.dev,
          ssr: options.ssr,
          reactVersion: options.reactVersion,
          moduleServerUrl: options.moduleServerUrl,
        });
      },
    }, await tmp());

    assertEquals(result.error, undefined);
    assertEquals(result.success, true);
    assertEquals(result.state, "ready");
    assertEquals(remoteReads, []);
    assertEquals(escapedRead, false);
    const manifest = parseReleaseAssetManifest(rec.manifest);
    assertExists(manifest);
    assertEquals(
      Object.keys(manifest.modules).sort(),
      ["components/Card.tsx", "pages/index.mdx"],
    );
  });

  it("rejects relative imports outside the project instead of publishing a root sibling", async () => {
    const sources = [
      {
        path: "pages/index.tsx",
        content: 'import Helper from "../../helper.ts"; export default Helper;',
      },
      { path: "helper.ts", content: 'export default () => "root-sibling-marker";' },
    ];
    const rec: Recorded = { uploads: [], manifest: null, states: [] };
    const result = await runReleaseAssetBuild({
      projectReference: "relative-imports",
      projectId: "proj-uuid",
      releaseId: "rel-uuid",
      releaseVersion: 1,
      releaseVersionRef: "rel-uuid",
      adapter: fsAdapter,
      dependencyMode: "source",
      loadConfig: () => Promise.resolve({} as VeryfrontConfig),
      client: makeClient(sources, rec, "relative-imports"),
      transform: transformToESM,
    }, await tmp());
    assertEquals(result.state, "failed");
    assertStringIncludes(result.error ?? "", "pages/index.tsx");
    assert(
      rec.uploads.every((upload) =>
        !new TextDecoder().decode(upload.bytes).includes("root-sibling-marker")
      ),
    );
  });

  for (const ending of ["ts", "tsx", "jsx", "mdx", "ts.js"]) {
    for (const sibling of [false, true]) {
      it(`publishes transformed relative and alias ${ending} imports with sibling=${sibling}`, async () => {
        const target = `lib/helper.${ending}`;
        const sources = [
          {
            path: "pages/index.tsx",
            content: `import Helper from "../${target}"; export default Helper;`,
          },
          {
            path: "pages/alias.tsx",
            content: `import Helper from "@/${target}"; export default Helper;`,
          },
          {
            path: target,
            content: ending === "mdx" ? "# intended" : 'export default () => "intended";',
          },
          ...(sibling
            ? [{ path: `${target}.js`, content: 'export default () => "sibling";' }]
            : []),
          ...(ending === "ts.js"
            ? [{ path: "lib/helper.ts", content: 'export default () => "other";' }]
            : []),
        ];
        const rec: Recorded = { uploads: [], manifest: null, states: [] };
        const result = await runReleaseAssetBuild({
          projectReference: "relative-imports",
          projectId: "proj-uuid",
          releaseId: "rel-uuid",
          releaseVersion: 1,
          releaseVersionRef: "rel-uuid",
          adapter: fsAdapter,
          dependencyMode: "source",
          loadConfig: () => Promise.resolve({} as VeryfrontConfig),
          client: makeClient(sources, rec, "relative-imports"),
          transform: transformToESM,
        }, await tmp());
        assertEquals(result.state, "ready", result.error);
        const manifest = parseReleaseAssetManifest(rec.manifest);
        assertExists(manifest);
        const helper = manifest.modules[target];
        assertExists(helper);
        for (const route of ["/", "/alias"]) {
          assert(manifest.routes[route]?.modules.includes(target), route);
          assert(!manifest.routes[route]?.modules.includes(`${target}.js`), route);
          const page: ReleaseAssetEntry | undefined =
            manifest.modules[route === "/" ? "pages/index.tsx" : "pages/alias.tsx"];
          assertExists(page);
          const upload: Recorded["uploads"][number] | undefined = rec.uploads.find((entry) =>
            entry.hash === page.contentHash
          );
          assertExists(upload);
          assertStringIncludes(
            new TextDecoder().decode(upload.bytes),
            `/_vf/assets/${helper.contentHash}.js`,
          );
        }
      });
    }
  }

  it("publishes MDX project imports by alias or relative path with or without extensions", async () => {
    const imports = {
      alias: "@/lib/counter",
      explicit: "@/lib/counter.tsx",
      relative: "../lib/counter",
      doc: "../lib/counter.tsx",
    };
    const sources = [
      ...Object.entries(imports).map(([name, specifier]) => ({
        path: `pages/${name}.mdx`,
        content: `import { Counter } from "${specifier}"\n\n<Counter />`,
      })),
      {
        path: "lib/counter.tsx",
        content: `import { useState } from "react";
          export function Counter() {
            const [count, setCount] = useState(0);
            return <button onClick={() => setCount(count + 1)}>{count}</button>;
          }`,
      },
      {
        path: "pages/private.mdx",
        content: 'import { privateValue } from "../server/private.ts";\n\n{privateValue}',
      },
      {
        path: "server/private.ts",
        content: '"use server"; export const privateValue = "private-fixture-marker";',
      },
    ];
    const rec: Recorded = { uploads: [], manifest: null, states: [] };
    const result = await runReleaseAssetBuild({
      projectReference: "mdx-imports",
      projectId: "proj-uuid",
      releaseId: "rel-uuid",
      releaseVersion: 1,
      releaseVersionRef: "rel-uuid",
      adapter: fsAdapter,
      dependencyMode: "source",
      loadConfig: () => Promise.resolve({ experimental: { rsc: true } } as VeryfrontConfig),
      client: makeClient(sources, rec, "mdx-imports"),
      transform: transformToESM,
    }, await tmp());

    assertEquals(result.state, "ready", result.error);
    const manifest = parseReleaseAssetManifest(rec.manifest);
    assertExists(manifest);
    assertEquals(Object.keys(manifest.routes).sort(), ["/alias", "/doc", "/explicit", "/relative"]);
    assertEquals(manifest.modules["server/private.ts"], undefined);
    assert(
      rec.uploads.every((upload) =>
        !new TextDecoder().decode(upload.bytes).includes("private-fixture-marker")
      ),
    );
    const counter = manifest.modules["lib/counter.tsx"];
    assertExists(counter);
    for (const [name, specifier] of Object.entries(imports)) {
      const path = `pages/${name}.mdx`;
      assertEquals(manifest.routes[`/${name}`]?.modules, [path, "lib/counter.tsx"], specifier);
      const page: ReleaseAssetEntry | undefined = manifest.modules[path];
      assertExists(page, specifier);
      const asset: Recorded["uploads"][number] | undefined = rec.uploads.find((upload) =>
        upload.hash === page.contentHash
      );
      assertExists(asset, specifier);
      assertStringIncludes(
        new TextDecoder().decode(asset.bytes),
        `"/_vf/assets/${counter.contentHash}.js"`,
        specifier,
      );
    }
  });

  for (const rsc of [true, false]) {
    it(`names the page and the import it could not resolve (rsc: ${rsc})`, async () => {
      const sources = [
        {
          path: "app/page.tsx",
          content: 'import Hero from "./components/Hero";\n\nexport default function Page() {\n' +
            "  return <Hero />;\n}\n",
        },
        {
          path: "package.json",
          content: JSON.stringify({ dependencies: { react: "19.2.4", "react-dom": "19.2.4" } }),
        },
      ];
      const rec: Recorded = { uploads: [], manifest: null, states: [] };

      const result = await runReleaseAssetBuild({
        projectReference: "missing-import-project",
        projectId: "proj-uuid",
        releaseId: "rel-uuid",
        releaseVersion: 1,
        releaseVersionRef: "rel-uuid",
        adapter: fsAdapter,
        dependencyMode: "source",
        loadConfig: () => Promise.resolve({ experimental: { rsc } } as VeryfrontConfig),
        client: makeClient(sources, rec, "missing-import-project"),
        transform: (source, sourceFile, projectDir, adapter, options) =>
          transformToESM(source, sourceFile, projectDir, adapter, {
            projectId: options.projectId,
            dev: options.dev,
            ssr: options.ssr,
            reactVersion: options.reactVersion,
            moduleServerUrl: options.moduleServerUrl,
          }),
      }, await tmp());

      assertEquals(result.success, false);
      assertEquals(
        result.error,
        rsc
          ? "Release asset coverage is incomplete: app/page.tsx: cannot find './components/Hero'"
          : "Release asset coverage is incomplete: app/page.tsx: cannot find 'app/components/Hero'",
      );
      assertEquals(rec.states.at(-1)?.error, result.error);
    });
  }
});
