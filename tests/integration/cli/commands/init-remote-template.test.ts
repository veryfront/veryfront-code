import "#veryfront/schemas/_test-setup.ts";

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { exists, makeTempDir, remove } from "#veryfront/testing/deno-compat.ts";
import { join } from "veryfront/internal/platform/path";
import { VeryfrontError } from "veryfront/errors";
import { initCommand } from "../../../../cli/commands/init/init-command.ts";
import { loadRemoteTemplate } from "../../../../cli/shared/remote-template.ts";
import { buildTarball, TEMPLATE_ENTRIES } from "../../../../cli/test-utils/template-tarball.ts";

const PNG_BYTES = "\x89PNG\r\n\x1a\n\x00\xff";

async function withParentDir(run: (parentDir: string) => Promise<void>): Promise<void> {
  const parentDir = await makeTempDir({ prefix: "veryfront-init-remote-" });
  try {
    await run(parentDir);
  } finally {
    await remove(parentDir, { recursive: true }).catch(() => {});
  }
}

/** A loader that serves `archive` for any repository and `catalog` for slugs. */
function offlineLoader(
  archive: Uint8Array<ArrayBuffer>,
  catalog: Array<Record<string, unknown>> = [],
  downloads: string[] = [],
): typeof loadRemoteTemplate {
  return (spec, dependencies) =>
    loadRemoteTemplate(spec, {
      ...dependencies,
      apiUrl: "https://api.example.test",
      catalogFetch: () => Promise.resolve(Response.json({ data: catalog })),
      githubFetch: (input) => {
        downloads.push(String(input));
        return Promise.resolve(new Response(archive));
      },
    });
}

function initOptions(parentDir: string, template: string) {
  return {
    name: "my-triage",
    parentDir,
    template,
    skipInstall: true,
    skipEnvPrompt: true,
    quiet: true,
  };
}

describe("veryfront init --template <remote>", () => {
  it("writes a curated template's repository as it is and lists its integrations", async () => {
    const archive = await buildTarball([
      ...TEMPLATE_ENTRIES,
      { path: "acme-triage-abc123/architecture.png", content: PNG_BYTES },
      { path: "acme-triage-abc123/scripts/dev.sh", content: "#!/bin/sh\n", mode: 0o755 },
    ]);
    const downloads: string[] = [];
    await withParentDir(async (parentDir) => {
      const result = await initCommand(initOptions(parentDir, "acme-triage"), {
        loadRemoteTemplate: offlineLoader(archive, [
          { slug: "acme-triage", coming_soon: false, repo_url: "https://github.com/acme/triage" },
        ], downloads),
      });
      assert(!result.cancelled);

      const projectDir = join(parentDir, "my-triage");
      assertEquals(downloads, ["https://codeload.github.com/acme/triage/tar.gz/HEAD"]);
      assertEquals(result.template, "acme-triage");
      assertEquals(result.templateRepository, "acme/triage");
      assertEquals(result.templateIntegrations, ["salesforce", "slack"]);

      // The repository's own package.json and .env.example are kept verbatim.
      assertEquals(
        await Deno.readTextFile(join(projectDir, "package.json")),
        '{"name":"acme-triage"}',
      );
      assertEquals(
        await Deno.readTextFile(join(projectDir, ".env.example")),
        "VERYFRONT_API_TOKEN=\n",
      );
      // Binary files are written byte for byte.
      assertEquals(
        await Deno.readFile(join(projectDir, "architecture.png")),
        new TextEncoder().encode(PNG_BYTES),
      );
      // The repository's .gitignore is merged with the CLI's entries.
      const gitignore = await Deno.readTextFile(join(projectDir, ".gitignore"));
      assertStringIncludes(gitignore, "coverage/");
      assertStringIncludes(gitignore, ".env");
      // Executable scripts stay executable.
      if (Deno.build.os !== "windows") {
        const { mode } = await Deno.stat(join(projectDir, "scripts", "dev.sh"));
        assertEquals((mode ?? 0) & 0o111, 0o111);
      }
      // Links are never written.
      assertEquals(await exists(join(projectDir, "CLAUDE.md")), false);
      assertEquals(await exists(join(projectDir, "docs")), false);
    });
  });

  it("takes a public GitHub repository as <owner>/<repo>", async () => {
    const archive = await buildTarball(TEMPLATE_ENTRIES);
    const downloads: string[] = [];
    await withParentDir(async (parentDir) => {
      const result = await initCommand(initOptions(parentDir, "acme/triage"), {
        loadRemoteTemplate: offlineLoader(archive, [], downloads),
      });
      assert(!result.cancelled);
      assertEquals(downloads, ["https://codeload.github.com/acme/triage/tar.gz/HEAD"]);
      assert(await exists(join(parentDir, "my-triage", "agents", "case-ingest.ts")));
    });
  });

  it("keeps bundled starters offline", async () => {
    await withParentDir(async (parentDir) => {
      const result = await initCommand(initOptions(parentDir, "minimal"), {
        loadRemoteTemplate: () => Promise.reject(new Error("a starter must not download")),
      });
      assert(!result.cancelled);
      assertEquals(result.template, "minimal");
      assertEquals(result.templateIntegrations, []);
    });
  });

  it("keeps TEMPLATE_NOT_FOUND for an unknown slug and creates nothing", async () => {
    await withParentDir(async (parentDir) => {
      const error = await assertRejects(() =>
        initCommand(initOptions(parentDir, "blog"), {
          loadRemoteTemplate: offlineLoader(new Uint8Array(), []),
        })
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "template-not-found");
      assertStringIncludes(error.message, "ai-agent");
      assertEquals(await exists(join(parentDir, "my-triage")), false);
    });
  });

  it("refuses to overwrite files already in the target directory", async () => {
    const archive = await buildTarball(TEMPLATE_ENTRIES);
    await withParentDir(async (parentDir) => {
      await Deno.mkdir(join(parentDir, "my-triage"));
      await Deno.writeTextFile(join(parentDir, "my-triage", "package.json"), "{}");
      const error = await assertRejects(() =>
        initCommand(initOptions(parentDir, "acme/triage"), {
          loadRemoteTemplate: offlineLoader(archive),
        })
      );
      assertInstanceOf(error, VeryfrontError);
      assertStringIncludes(error.message, "package.json");
      assertEquals(await Deno.readTextFile(join(parentDir, "my-triage", "package.json")), "{}");
    });
  });

  it("rejects --integrations with a remote template", async () => {
    const archive = await buildTarball(TEMPLATE_ENTRIES);
    await withParentDir(async (parentDir) => {
      const error = await assertRejects(() =>
        initCommand({ ...initOptions(parentDir, "acme/triage"), integrations: ["slack"] }, {
          loadRemoteTemplate: offlineLoader(archive),
        })
      );
      assertStringIncludes(error instanceof Error ? error.message : "", "--integrations");
    });
  });
});
