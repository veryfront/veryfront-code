import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { aliasStrategy } from "#veryfront/transforms/import-rewriter/strategies/alias-strategy.ts";
import { relativeStrategy } from "#veryfront/transforms/import-rewriter/strategies/relative-strategy.ts";
import { rewriteWithImportRewriteCore } from "#veryfront/transforms/import-rewriter/core.ts";

// Imports as authors write them resolve as the server render does: an exact
// file first, then the usual extension order (.tsx, .ts, .jsx, .js, .mjs,
// .mdx, .md) and the usual folders. Production before 025c6cfd09 served these.
const RUNTIMES = [
  { name: "local", isLocalProject: true, isProxyMode: false, dev: true },
  { name: "preview", isLocalProject: false, isProxyMode: true, mode: "preview" },
  {
    name: "published standalone",
    isLocalProject: true,
    isProxyMode: false,
    releaseId: "rel-authored-imports",
    mode: "production",
  },
] as const;

const MARKER = "right-file-marker";
const OTHER = "other-file-marker";

interface Case {
  name: string;
  specifiers: string[];
  files: Record<string, string>;
}

const CASES: Case[] = [
  ...[".md", ".mdx", ".ts", ".js"].map((sibling) => ({
    name: `no ending, X.tsx beside X${sibling}`,
    specifiers: ["../components/X", "@/components/X"],
    files: {
      "components/X.tsx": `export default function X() { return "${MARKER}"; }`,
      [`components/X${sibling}`]: sibling === ".md" || sibling === ".mdx"
        ? `# ${OTHER}\n`
        : `export default function X() { return "${OTHER}"; }`,
    },
  })),
  {
    name: "another source ending, only X.tsx",
    specifiers: ["../components/X.jsx", "../components/X.ts", "@/components/X.jsx"],
    files: { "components/X.tsx": `export default function X() { return "${MARKER}"; }` },
  },
  {
    name: "alias with ending, file under src/",
    specifiers: ["@/components/X.tsx"],
    files: { "src/components/X.tsx": `export default function X() { return "${MARKER}"; }` },
  },
  {
    name: "exact file wins over a sibling earlier in the order",
    specifiers: ["../components/X.ts", "@/components/X.ts"],
    files: {
      "components/X.ts": `export default function X() { return "${MARKER}"; }`,
      "components/X.tsx": `export default function X() { return "${OTHER}"; }`,
    },
  },
];

for (const testCase of CASES) {
  for (const runtime of RUNTIMES) {
    it(`serves the authored import (${testCase.name}) in ${runtime.name}`, async () => {
      const projectDir = await makeTempDir({ prefix: "vf-authored-import-" });
      try {
        await Deno.mkdir(`${projectDir}/pages`, { recursive: true });
        for (const [path, content] of Object.entries(testCase.files)) {
          await Deno.mkdir(`${projectDir}/${path.slice(0, path.lastIndexOf("/"))}`, {
            recursive: true,
          });
          await Deno.writeTextFile(`${projectDir}/${path}`, content);
        }
        // Preview serves only files that a page loads.
        await Deno.writeTextFile(
          `${projectDir}/pages/index.tsx`,
          testCase.specifiers.map((specifier, index) =>
            `import X${index} from "${specifier}";`
          ).join("\n") + "\nexport default X0;\n",
        );
        for (const specifier of testCase.specifiers) {
          const rewritten = await rewriteWithImportRewriteCore({
            code: `import X from "${specifier}";`,
            strategies: [aliasStrategy, relativeStrategy],
            context: {
              filePath: `${projectDir}/pages/index.tsx`,
              projectDir,
              projectId: "test",
              target: "browser",
              dev: true,
              reactVersion: REACT_DEFAULT_VERSION,
              moduleServerUrl: "/_vf_modules",
            },
          });
          const address = /\/_vf_modules\/[^";]+/.exec(rewritten)![0];
          const response = await serveModule(new Request(`http://localhost:3000${address}`), {
            projectId: "test",
            projectDir,
            adapter: denoAdapter,
            ...runtime,
          });
          const body = await response.text();
          assertEquals(response.status, 200, `${specifier} -> ${address}`);
          assertStringIncludes(body, MARKER, `${specifier} -> ${address}`);
          assertEquals(body.includes(OTHER), false, `${specifier} -> ${address}`);
        }
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  }
}
