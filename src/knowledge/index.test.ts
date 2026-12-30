import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  exists,
  mkdir,
  remove,
  withTempDir,
  writeTextFile,
} from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { join } from "#veryfront/compat/path";
import { clearEmbeddingProviders, registerEmbeddingProvider } from "#veryfront/embedding/index.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  createSearchKnowledgeTool,
  findUnmatchedProjectKnowledgeScopeIncludes,
  formatKnowledgeContext,
  normalizeProjectKnowledgeScopeSelector,
  projectKnowledge,
  searchProjectKnowledge,
} from "./index.ts";

function registerTestEmbeddingProvider(): void {
  registerEmbeddingProvider("test", () =>
    ({
      specificationVersion: "v2",
      provider: "test",
      modelId: "test/demo",
      maxEmbeddingsPerCall: undefined,
      supportsParallelCalls: true,
      async doEmbed({ values }: { values: string[] }) {
        return {
          embeddings: values.map((value) => {
            const vector = new Array<number>(1536).fill(0);
            vector[0] = value.toLowerCase().includes("login") ? 10 : value.length;
            vector[1] = value.toLowerCase().includes("sso") ? 10 : 0;
            return vector;
          }),
          usage: { tokens: 0 },
          rawResponse: undefined,
          warnings: [],
        };
      },
    }) as never);
}

describe("projectKnowledge", () => {
  afterEach(() => {
    clearEmbeddingProviders();
  });

  it("keeps the original document readable when frontmatter is malformed", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      const content = "---\ntype: [unfinished\n---\n\n# Original body\n[Related](related.md)\n";
      await writeTextFile(join(projectDir, "knowledge", "malformed.md"), content);
      const knowledge = projectKnowledge({ projectDir, model: "test/demo" });
      const result = await knowledge.lookup({
        query: "malformed",
        lookup_target: { path: "knowledge/malformed.md" },
      });
      assertEquals(result.data.length, 1);
      assertEquals(result.data[0]?.content, content);
    });
  });

  it("returns an explicitly requested empty document as empty content", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(join(projectDir, "knowledge", "empty.md"), "");
      const result = await projectKnowledge({ projectDir, model: "test/demo" }).lookup({
        query: "empty",
        lookup_target: { path: "knowledge/empty.md" },
      });
      assertEquals(result.data.length, 1);
      assertEquals(result.data[0]?.content, "");
    });
  });

  it("retrieves source-controlled project knowledge with default paths", async () => {
    registerTestEmbeddingProvider();

    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "login-troubleshooting.md"),
        [
          "# Login troubleshooting",
          "",
          "Escalate blocked SSO login issues after a deployment.",
        ].join("\n"),
      );

      const knowledge = projectKnowledge({
        projectDir,
        model: "test/demo",
      });
      await knowledge.index();

      const result = await knowledge.retrieve("SSO login after deployment");

      assertEquals(result.query, "SSO login after deployment");
      assertEquals(result.matches.length, 1);
      assertEquals(result.matches[0]?.title, "login-troubleshooting");
      assertStringIncludes(result.context, "[login-troubleshooting]");
      assertStringIncludes(result.context, "Escalate blocked SSO login issues");
      assertEquals(await exists(join(projectDir, "data", "knowledge-index.json")), true);
    });
  });

  it("does not index or search for blank queries", async () => {
    registerTestEmbeddingProvider();

    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(join(projectDir, "knowledge", "login.md"), "Login help");

      const knowledge = projectKnowledge({
        projectDir,
        model: "test/demo",
      });
      const result = await knowledge.retrieve(" \n\t ");

      assertEquals(result, { query: "", matches: [], context: "" });
      assertEquals(await exists(join(projectDir, "data", "knowledge-index.json")), false);
    });
  });

  it("rejects caller-supplied semantic document scopes", async () => {
    const knowledge = projectKnowledge({ model: "test/demo" });

    await assertRejects(
      () =>
        knowledge.retrieve("policy", {
          documentScope: {
            version: 1,
            path_flavor: "posix",
            include_all: false,
            includes: ["knowledge/public/**"],
            excludes: [],
            content_dir: "knowledge",
            resolved_content_dir: "/repo/knowledge",
          },
        } as never),
      Error,
      "per-call documentScope is not supported",
    );
  });

  it("applies retrieve maxQueryChars overrides to the RAG query once", async () => {
    const embeddedValues: string[] = [];
    registerEmbeddingProvider("capture", () =>
      ({
        specificationVersion: "v2",
        provider: "capture",
        modelId: "capture/demo",
        maxEmbeddingsPerCall: undefined,
        supportsParallelCalls: true,
        async doEmbed({ values }: { values: string[] }) {
          embeddedValues.push(...values);
          return {
            embeddings: values.map((value) => {
              const vector = new Array<number>(1536).fill(0);
              vector[0] = value === "login" ? 10 : value.length;
              return vector;
            }),
          };
        },
      }) as never);

    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(join(projectDir, "knowledge", "login.md"), "login");

      const knowledge = projectKnowledge({
        projectDir,
        model: "capture/demo",
        maxQueryChars: 1,
      });
      await knowledge.index();
      embeddedValues.length = 0;

      const result = await knowledge.retrieve("login failed", { maxQueryChars: 5 });

      assertEquals(result.query, "login");
      assertEquals(embeddedValues.includes("login"), true);
      assertEquals(embeddedValues.includes("l"), false);
    });
  });

  it("returns the requested topK after filtering scoped RAG documents", async () => {
    registerTestEmbeddingProvider();

    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge", "public"), { recursive: true });
      await mkdir(join(projectDir, "knowledge", "private"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "private", "sso.md"),
        "Private login SSO runbook.",
      );
      await writeTextFile(
        join(projectDir, "knowledge", "public", "login.md"),
        "Public login runbook.",
      );

      const knowledge = projectKnowledge({
        projectDir,
        model: "test/demo",
        scope: "knowledge/public/**",
      });

      await knowledge.index();
      const result = await knowledge.retrieve("login SSO", { topK: 1 });

      assertEquals(result.matches.length, 1);
      assertEquals(result.matches[0]?.source, join(projectDir, "knowledge", "public", "login.md"));
      assertStringIncludes(result.context, "[public/login]");
      assertStringIncludes(result.context, "Public login runbook.");
    });
  });

  it("excludes out-of-project RAG result sources without aborting scoped retrieval", async () => {
    registerTestEmbeddingProvider();

    await withTempDir(async (projectDir) => {
      const storagePath = join(projectDir, "data", "knowledge-index.json");
      await mkdir(join(projectDir, "data"), { recursive: true });
      await writeTextFile(
        storagePath,
        JSON.stringify({
          documents: [
            {
              id: "outside-source",
              title: "Outside source",
              source: "../outside/source.md",
              type: "md",
              createdAt: 1,
            },
            {
              id: "outside-content-dir",
              title: "Outside content dir",
              source: "docs/private.md",
              type: "md",
              createdAt: 2,
            },
            {
              id: "public-login",
              title: "Public login",
              source: "knowledge/public/login.md",
              type: "md",
              createdAt: 3,
            },
          ],
          chunks: [
            {
              id: "outside-source-chunk",
              documentId: "outside-source",
              text: "Outside source content.",
              embedding: [1, 0],
              index: 0,
            },
            {
              id: "outside-content-dir-chunk",
              documentId: "outside-content-dir",
              text: "Outside content directory content.",
              embedding: [1, 0],
              index: 0,
            },
            {
              id: "public-login-chunk",
              documentId: "public-login",
              text: "Public login content.",
              embedding: [1, 0],
              index: 0,
            },
          ],
        }),
      );

      const knowledge = projectKnowledge({
        projectDir,
        storagePath,
        model: "test/demo",
        scope: "knowledge/public/**",
      });

      const result = await knowledge.retrieve("login", { topK: 10 });

      assertEquals(result.matches.map((match) => match.source), ["knowledge/public/login.md"]);
      assertStringIncludes(result.context, "Public login content.");
    });
  });

  it("filters scoped RAG documents before ranking chunks", async () => {
    registerTestEmbeddingProvider();

    await withTempDir(async (projectDir) => {
      const storagePath = join(projectDir, "data", "knowledge-index.json");
      await mkdir(join(projectDir, "data"), { recursive: true });
      const privateChunks = Array.from({ length: 51 }, (_, index) => ({
        id: `private-overranked-chunk-${index}`,
        documentId: "private-overranked",
        text: `Private login content ${index}.`,
        embedding: [1, 0],
        index,
      }));
      await writeTextFile(
        storagePath,
        JSON.stringify({
          documents: [
            {
              id: "private-overranked",
              title: "Private overranked",
              source: "knowledge/private/overranked.md",
              type: "md",
              createdAt: 1,
            },
            {
              id: "public-answer",
              title: "Public answer",
              source: "knowledge/public/answer.md",
              type: "md",
              createdAt: 2,
            },
          ],
          chunks: [
            ...privateChunks,
            {
              id: "public-answer-chunk",
              documentId: "public-answer",
              text: "Public login content.",
              embedding: [1, 0],
              index: 0,
            },
          ],
        }),
      );

      const knowledge = projectKnowledge({
        projectDir,
        storagePath,
        model: "test/demo",
        scope: {
          "knowledge/**": true,
          "knowledge/private/**": false,
        },
      });

      const result = await knowledge.retrieve("login", { topK: 1 });

      assertEquals(result.matches.map((match) => match.source), ["knowledge/public/answer.md"]);
      assertStringIncludes(result.context, "Public login content.");
    });
  });

  it("does not validate candidate paths for false knowledge scopes", async () => {
    registerTestEmbeddingProvider();

    await withTempDir(async (projectDir) => {
      const storagePath = join(projectDir, "data", "knowledge-index.json");
      await mkdir(join(projectDir, "data"), { recursive: true });
      await writeTextFile(
        storagePath,
        JSON.stringify({
          documents: [
            {
              id: "outside-source",
              title: "Outside source",
              source: "../outside/source.md",
              type: "md",
              createdAt: 1,
            },
          ],
          chunks: [
            {
              id: "outside-source-chunk",
              documentId: "outside-source",
              text: "Outside source content.",
              embedding: [1, 0],
              index: 0,
            },
          ],
        }),
      );

      const knowledge = projectKnowledge({
        projectDir,
        storagePath,
        model: "test/demo",
        scope: false,
      });

      const result = await knowledge.retrieve("login", { topK: 10 });

      assertEquals(result.matches, []);
      assertEquals(result.context, "");
    });
  });

  it("normalizes relative projectDir RAG sources before scoped filtering", async () => {
    registerTestEmbeddingProvider();

    const workspaceDir = join(".tmp", `knowledge-relative-${crypto.randomUUID()}`);
    const projectDir = join(workspaceDir, "my-project");
    try {
      await mkdir(join(projectDir, "docs", "knowledge", "public"), { recursive: true });
      await mkdir(join(projectDir, "docs", "knowledge", "private"), { recursive: true });
      await writeTextFile(
        join(projectDir, "docs", "knowledge", "public", "login.md"),
        "Public login SSO runbook.",
      );
      await writeTextFile(
        join(projectDir, "docs", "knowledge", "private", "login.md"),
        "Private login SSO runbook.",
      );

      const knowledge = projectKnowledge({
        projectDir,
        contentDir: "docs/knowledge",
        model: "test/demo",
        scope: {
          "docs/knowledge/public/**": true,
          "docs/knowledge/private/**": false,
        },
      });

      await knowledge.index();
      const result = await knowledge.retrieve("login SSO", { topK: 10 });

      assertEquals(result.matches.length, 1);
      assertEquals(
        result.matches[0]?.source,
        join(projectDir, "docs", "knowledge", "public", "login.md"),
      );
      assertStringIncludes(result.context, "[public/login]");
      assertStringIncludes(result.context, "Public login SSO runbook.");
    } finally {
      await remove(workspaceDir, { recursive: true }).catch(() => {});
    }
  });

  it("keeps indexing explicit on non-blank retrieval", async () => {
    registerTestEmbeddingProvider();

    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "login.md"),
        "Login troubleshooting content.",
      );

      const knowledge = projectKnowledge({
        projectDir,
        model: "test/demo",
      });
      const result = await knowledge.retrieve("login");

      assertEquals(result.matches, []);
      assertEquals(result.context, "");
      assertEquals(await exists(join(projectDir, "data", "knowledge-index.json")), false);
    });
  });

  it("looks up local OKF knowledge frontmatter with the hosted response shape", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "billing-escalation.md"),
        [
          "---",
          "type: runbook",
          "title: Billing escalation",
          "description: Escalate billing disputes to finance after account review.",
          "added: 2026-06-26",
          "tags:",
          "  - billing",
          "  - escalation",
          "---",
          "",
          "# Billing escalation",
          "",
          "Body text should not be required for manifest lookup.",
        ].join("\n"),
      );
      await writeTextFile(
        join(projectDir, "knowledge", "login-troubleshooting.md"),
        [
          "---",
          "type: runbook",
          "title: Login troubleshooting",
          "description: Diagnose SSO failures after releases.",
          "tags:",
          "  - auth",
          "---",
          "",
          "# Login troubleshooting",
        ].join("\n"),
      );

      const result = await projectKnowledge({ projectDir }).lookup({
        query: "billing escalation",
        limit: 3,
      });

      assertEquals(result.query, "billing escalation");
      assertEquals(result.mode, "search");
      assertEquals(result.returned, 1);
      assertEquals(result.total_matches, 1);
      assertEquals(result.data[0]?.path, "knowledge/billing-escalation.md");
      assertEquals(result.data[0]?.matched_fields.includes("title"), true);
      assertEquals(
        result.data[0]?.frontmatter.find((field) => field.key === "title")?.value,
        "Billing escalation",
      );
      assertEquals(
        result.data[0]?.frontmatter.find((field) => field.key === "added")?.value,
        "2026-06-26",
      );
      assertEquals(result.shard, { shard_index: 0, shard_count: 1, total_items: 2 });
    });
  });

  it("returns document-text passages, without content, for a local body-only match", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "sso-recovery.md"),
        [
          "---",
          "type: Playbook",
          "title: SSO recovery",
          "---",
          "",
          "# SSO recovery",
          "",
          "Verify the issuer, audience, callback URL, and current signing key.",
        ].join("\n"),
      );

      const result = await projectKnowledge({ projectDir }).lookup({ query: "signing key" });

      assertEquals(result.mode, "search");
      assertEquals(result.data[0]?.path, "knowledge/sso-recovery.md");
      assertEquals(result.data[0]?.matched_fields, ["content"]);
      assertEquals(result.data[0]?.passages, [{
        text: "Verify the issuer, audience, callback URL, and current signing key.",
      }]);
      assertEquals(result.data[0]?.content, undefined);
    });
  });

  it("keeps an allowed label before a divider while masking an adjacent private link", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      const label = "[vacation policy]()";
      const text = ["---", "---", "[confidential](private.md)", "", label, "", "---", "", "More."];
      await writeTextFile(join(projectDir, "knowledge", "guide.md"), text.join("\n"));
      await writeTextFile(join(projectDir, "knowledge", "private.md"), "Restricted text.");
      const unrestricted = await searchProjectKnowledge({ query: "confidential" }, { projectDir });
      assertEquals(unrestricted.mode, "search");
      const options = {
        projectDir,
        scope: { "knowledge/**": true, "knowledge/private.md": false },
      };
      const visible = await searchProjectKnowledge({ query: "vacation policy" }, options);
      assertEquals(visible.shard.total_items, 1);
      assertEquals(visible.data[0]?.passages, [{ text: label }]);
      const hidden = await searchProjectKnowledge({ query: "confidential" }, options);
      assertEquals(hidden.mode, "browse");
    });
  });

  it("partitions the local knowledge manifest across lookup shards", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      const allPaths: string[] = [];
      for (const name of ["alpha", "beta", "gamma", "delta"]) {
        await writeTextFile(
          join(projectDir, "knowledge", `${name}.md`),
          [
            "---",
            "type: runbook",
            `title: ${name}`,
            "---",
            "",
            `${name} content.`,
          ].join("\n"),
        );
        allPaths.push(`knowledge/${name}.md`);
      }

      const knowledge = projectKnowledge({ projectDir });
      const firstShard = await knowledge.lookup({
        query: "zxqv yjkp",
        limit: 100,
        shard_count: 2,
        shard_index: 0,
      });
      const secondShard = await knowledge.lookup({
        query: "zxqv yjkp",
        limit: 100,
        shard_count: 2,
        shard_index: 1,
      });

      const pathsA = firstShard.data.map((item) => item.path);
      const pathsB = secondShard.data.map((item) => item.path);

      assertEquals(
        [...pathsA, ...pathsB].sort(),
        [...allPaths].sort(),
        "shards partition the manifest without loss",
      );
      assertEquals(
        pathsA.some((path) => pathsB.includes(path)),
        false,
        "shards do not overlap",
      );
      assertEquals(
        firstShard.shard.total_items + secondShard.shard.total_items,
        allPaths.length,
        "shard.total_items reports the shard size, not the whole manifest",
      );
    });
  });

  it("clamps lookup limits to the supported page range", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      for (let index = 0; index < 13; index++) {
        await writeTextFile(
          join(projectDir, "knowledge", `doc-${index.toString().padStart(2, "0")}.md`),
          [
            "---",
            "type: runbook",
            `title: Doc ${index}`,
            "---",
            "",
            "Doc content.",
          ].join("\n"),
        );
      }

      const knowledge = projectKnowledge({ projectDir });
      const capped = await knowledge.lookup({ query: "zxqv yjkp", limit: 100 });
      const floored = await knowledge.lookup({ query: "zxqv yjkp", limit: 0 });
      const defaulted = await knowledge.lookup({ query: "zxqv yjkp" });

      assertEquals(capped.returned, 12, "lookup limits are capped at MAX_LOOKUP_LIMIT");
      assertEquals(floored.returned, 1, "a non-positive limit clamps up to one entry");
      // Hosted search_knowledge defaults to 6; the local helper keeps 8 until that gap is decided.
      assertEquals(defaulted.returned, 8, "an omitted limit returns the local default of 8");
      assertEquals(
        typeof floored.page_info.next,
        "string",
        "a clamped page still advances its cursor",
      );
    });
  });

  it("returns document content for explicit local knowledge lookup targets", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "login-troubleshooting.md"),
        [
          "---",
          "type: runbook",
          "title: Login troubleshooting",
          "description: Diagnose SSO failures after releases.",
          "---",
          "",
          "# Login troubleshooting",
          "",
          "Check identity provider metadata and callback URL changes.",
        ].join("\n"),
      );

      const knowledge = projectKnowledge({ projectDir });
      const searchResult = await knowledge.lookup({ query: "login troubleshooting" });
      const lookupResult = await knowledge.lookup({
        query: "login troubleshooting",
        lookup_target: { path: "knowledge/login-troubleshooting.md" },
      });

      assertEquals(searchResult.data[0]?.content, undefined);
      assertEquals(lookupResult.returned, 1);
      assertEquals(lookupResult.data[0]?.path, "knowledge/login-troubleshooting.md");
      assertStringIncludes(
        lookupResult.data[0]?.content ?? "",
        "Check identity provider metadata and callback URL changes.",
      );
    });
  });

  it("limits local knowledge lookup results and explicit content targets by scope", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge", "public"), { recursive: true });
      await mkdir(join(projectDir, "knowledge", "private"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "public", "billing.md"),
        [
          "---",
          "type: runbook",
          "title: Billing escalation",
          "---",
          "",
          "Billing content.",
        ].join("\n"),
      );
      await writeTextFile(
        join(projectDir, "knowledge", "private", "payroll.md"),
        [
          "---",
          "type: runbook",
          "title: Payroll escalation",
          "---",
          "",
          "Payroll content.",
        ].join("\n"),
      );

      const knowledge = projectKnowledge({
        projectDir,
        scope: "knowledge/public/**",
      });
      const browse = await knowledge.lookup({ query: "zxqv yjkp", limit: 10 });
      const deniedTarget = await knowledge.lookup({
        query: "payroll",
        lookup_target: { path: "knowledge/private/payroll.md" },
      });

      assertEquals(browse.mode, "browse");
      assertEquals(browse.total_matches, 1);
      assertEquals(browse.shard.total_items, 1);
      assertEquals(browse.data.map((item) => item.path), ["knowledge/public/billing.md"]);
      assertEquals(deniedTarget.returned, 0);
      assertEquals(deniedTarget.data, []);
    });
  });

  it("applies knowledge scope map exclusions after inclusions", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge", "support"), { recursive: true });
      await mkdir(join(projectDir, "knowledge", "support", "drafts"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "support", "published.md"),
        [
          "---",
          "type: runbook",
          "title: Published support",
          "---",
          "",
          "Published support content.",
        ].join("\n"),
      );
      await writeTextFile(
        join(projectDir, "knowledge", "support", "drafts", "internal.md"),
        [
          "---",
          "type: runbook",
          "title: Internal draft",
          "---",
          "",
          "Draft content.",
        ].join("\n"),
      );

      const result = await searchProjectKnowledge(
        { query: "support", limit: 10 },
        {
          projectDir,
          scope: {
            "knowledge/support/**": true,
            "knowledge/support/drafts/**": false,
          },
        },
      );

      assertEquals(result.data.map((item) => item.path), [
        "knowledge/support/published.md",
      ]);
      assertEquals(result.shard.total_items, 1);
    });
  });

  it("uses the shared glob grammar for scoped knowledge access", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge", "support"), { recursive: true });
      await mkdir(join(projectDir, "knowledge", "other"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "login.md"),
        [
          "---",
          "type: runbook",
          "title: Root login",
          "---",
          "",
          "Root login content.",
        ].join("\n"),
      );
      await writeTextFile(
        join(projectDir, "knowledge", "support", "login.md"),
        [
          "---",
          "type: runbook",
          "title: Support login",
          "---",
          "",
          "Support login content.",
        ].join("\n"),
      );
      await writeTextFile(
        join(projectDir, "knowledge", "other", "faq-a.md"),
        [
          "---",
          "type: runbook",
          "title: FAQ A",
          "---",
          "",
          "FAQ content.",
        ].join("\n"),
      );
      await writeTextFile(
        join(projectDir, "knowledge", "other", "faq-ab.md"),
        [
          "---",
          "type: runbook",
          "title: FAQ AB",
          "---",
          "",
          "FAQ content.",
        ].join("\n"),
      );

      const result = await searchProjectKnowledge(
        { query: "zxqv yjkp", limit: 10 },
        {
          projectDir,
          scope: [
            "knowledge/**/login.md",
            "knowledge/other/faq-?.md",
          ],
        },
      );

      assertEquals(result.data.map((item) => item.path), [
        "knowledge/login.md",
        "knowledge/other/faq-a.md",
        "knowledge/support/login.md",
      ]);
      assertEquals(result.shard.total_items, 3);
    });
  });

  it("supports false, empty, and exclusion-only knowledge scopes as empty grants", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "public.md"),
        [
          "---",
          "type: runbook",
          "title: Public",
          "---",
          "",
          "Public content.",
        ].join("\n"),
      );
      await writeTextFile(
        join(projectDir, "knowledge", "private.md"),
        [
          "---",
          "type: runbook",
          "title: Private",
          "---",
          "",
          "Private content.",
        ].join("\n"),
      );

      const disabled = await searchProjectKnowledge(
        { query: "zxqv yjkp", limit: 10 },
        { projectDir, scope: false },
      );
      const excluded = await searchProjectKnowledge(
        { query: "zxqv yjkp", limit: 10 },
        { projectDir, scope: { "knowledge/private.md": false } },
      );
      const emptyArray = await searchProjectKnowledge(
        { query: "zxqv yjkp", limit: 10 },
        { projectDir, scope: [] },
      );
      const emptyMap = await searchProjectKnowledge(
        { query: "zxqv yjkp", limit: 10 },
        { projectDir, scope: {} },
      );

      assertEquals(disabled.total_matches, 0);
      assertEquals(disabled.shard.total_items, 0);
      assertEquals(excluded.total_matches, 0);
      assertEquals(excluded.shard.total_items, 0);
      assertEquals(emptyArray.total_matches, 0);
      assertEquals(emptyArray.shard.total_items, 0);
      assertEquals(emptyMap.total_matches, 0);
      assertEquals(emptyMap.shard.total_items, 0);
    });
  });

  it("keeps a project-authored knowledge scope that matches no file", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "public.md"),
        ["---", "type: runbook", "title: Public", "---", "", "Public content."].join("\n"),
      );

      const scopedSearch = await searchProjectKnowledge(
        { query: "zxqv yjkp", limit: 10 },
        { projectDir, scope: ["knowledge/absent.md"] },
      );
      const scopedTool = await createSearchKnowledgeTool({
        projectDir,
        scope: ["knowledge/absent.md"],
      }).execute({ query: "zxqv yjkp", limit: 10 });

      assertEquals(scopedSearch.total_matches, 0);
      assertEquals(scopedSearch.shard.total_items, 0);
      assertEquals(scopedTool.total_matches, 0);
      assertEquals(scopedTool.shard.total_items, 0);
    });
  });

  it("does not read hosted knowledge files when scope cannot grant access", async () => {
    const requestedUrls: string[] = [];

    const result = await withMockFetch(async (input: RequestInfo | URL) => {
      requestedUrls.push(input instanceof Request ? input.url : String(input));
      return new Response(JSON.stringify({ error: "unexpected request" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }, () =>
      runWithRequestContext(
        {
          projectSlug: "acme",
          projectId: "project-1",
          token: "tenant-token",
          productionMode: true,
          releaseId: "release-1",
        },
        () =>
          createSearchKnowledgeTool({
            scope: { "knowledge/private.md": false },
          }).execute({ query: "zxqv yjkp", limit: 10 }),
      ));

    assertEquals(result.total_matches, 0);
    assertEquals(result.shard.total_items, 0);
    assertEquals(requestedUrls, []);
  });

  it("rejects unsupported knowledge scope objects and unsafe scoped paths", async () => {
    const unsupportedCollectionScope = await assertRejects(() =>
      searchProjectKnowledge(
        { query: "billing" },
        {
          projectDir: ".",
          scope: { collections: ["support"] } as unknown as Record<string, boolean>,
        },
      )
    );
    const unsupportedCollectionNamespace = await assertRejects(() =>
      searchProjectKnowledge(
        { query: "billing" },
        { projectDir: ".", scope: "collection:support" },
      )
    );
    const unsupportedBangScope = await assertRejects(() =>
      searchProjectKnowledge(
        { query: "billing" },
        { projectDir: ".", scope: ["knowledge/**", "!knowledge/private/**"] },
      )
    );
    const escapingScope = await assertRejects(() =>
      searchProjectKnowledge({ query: "billing" }, { projectDir: ".", scope: "../secrets/**" })
    );
    const escapingTarget = await assertRejects(() =>
      searchProjectKnowledge(
        { query: "billing", lookup_target: { path: "../secrets.md" } },
        { projectDir: "." },
      )
    );

    assertInstanceOf(unsupportedCollectionScope, Error);
    assertEquals(unsupportedCollectionScope.message, "Invalid knowledge scope selector");
    assertInstanceOf(unsupportedCollectionNamespace, Error);
    assertEquals(unsupportedCollectionNamespace.message, "Invalid knowledge scope selector");
    assertInstanceOf(unsupportedBangScope, Error);
    assertEquals(unsupportedBangScope.message, "Invalid knowledge scope selector");
    assertInstanceOf(escapingScope, Error);
    assertEquals(escapingScope.message, "Invalid knowledge scope path");
    assertInstanceOf(escapingTarget, Error);
    assertEquals(escapingTarget.message, "Invalid knowledge lookup target path");
  });

  it("normalizes knowledge scopes with bounded plain data selectors", () => {
    const normalized = normalizeProjectKnowledgeScopeSelector({
      "knowledge/support/**": true,
      "knowledge/support/drafts/**": false,
    });

    assertEquals(normalized, {
      includes: ["knowledge/support/**"],
      excludes: ["knowledge/support/drafts/**"],
      includeAll: false,
    });
    assertEquals(normalizeProjectKnowledgeScopeSelector(["knowledge/support/**"]).includes, [
      "knowledge/support/**",
    ]);
    assertEquals(Object.isFrozen(normalized.includes), true);
    assertThrows(
      () => normalizeProjectKnowledgeScopeSelector(["knowledge/**", ...Array(1_024).fill("x")]),
      Error,
      "Invalid knowledge scope selector",
    );
    assertThrows(
      () => normalizeProjectKnowledgeScopeSelector("knowledge/" + "x".repeat(4_097)),
      Error,
      "Invalid knowledge scope path",
    );
    assertThrows(
      () => normalizeProjectKnowledgeScopeSelector(["knowledge/**", "!knowledge/private/**"]),
      Error,
      "Invalid knowledge scope selector",
    );
    assertThrows(
      () => normalizeProjectKnowledgeScopeSelector({ "!knowledge/private/**": false }),
      Error,
      "Invalid knowledge scope selector",
    );

    const accessorScope: Record<string, boolean> = {};
    Object.defineProperty(accessorScope, "knowledge/private.md", {
      enumerable: true,
      get() {
        return true;
      },
    });
    assertThrows(
      () => normalizeProjectKnowledgeScopeSelector(accessorScope),
      Error,
      "Invalid knowledge scope selector",
    );
  });

  it("keeps local continuations within their project, selectors and run", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      for (const name of ["a", "b", "c"]) {
        await writeTextFile(join(projectDir, "knowledge", name + ".md"), "billing");
      }
      const config = { projectDir, scope: { "knowledge/**": true, "knowledge/c.md": false } };
      const context = { runId: "parent", agentId: "reader" };
      const first = await searchProjectKnowledge({ query: "billing", limit: 1 }, config, context);
      const cursor = first.page_info.next!;
      assertEquals(typeof cursor, "string");
      const next = await searchProjectKnowledge({ cursor }, config, context);
      assertEquals(next.data.map((item) => item.path), ["knowledge/b.md"]);
      for (
        const scope of [true, false, "knowledge/b.md", {
          "knowledge/**": true,
          "knowledge/a.md": false,
        }]
      ) {
        await assertRejects(() =>
          searchProjectKnowledge({ cursor }, { projectDir, scope }, context)
        );
      }
      await assertRejects(() =>
        searchProjectKnowledge({ cursor }, config, { ...context, runId: "child" })
      );
      await withTempDir(async (other) => {
        await assertRejects(() =>
          searchProjectKnowledge({ cursor }, { ...config, projectDir: other }, context)
        );
      });
    });
  });

  it("uses a consistent hosted configuration for each lookup", async () => {
    const origins: string[] = [];
    await withMockFetch((input) => {
      origins.push(new URL(input instanceof Request ? input.url : String(input)).origin);
      return Promise.resolve(Response.json({
        data: [],
        page_info: { self: null, first: null, next: null, prev: null },
      }));
    }, () =>
      runWithRequestContext(
        { projectSlug: "acme", projectId: "project-1", token: "fixture", productionMode: false },
        async () => {
          const query = { query: "billing" };
          const apiUrl = "https://api.example.test";
          await searchProjectKnowledge(query);
          await searchProjectKnowledge(query, {}, { apiUrl });
          await searchProjectKnowledge(query, {}, { apiUrl, authToken: "" });
          await searchProjectKnowledge(query, {}, { apiUrl, authToken: "fixture-two" });
        },
      ));
    assertEquals(origins.length, 4);
    assertEquals(origins[1] === origins[0], true);
    assertEquals(origins[2] === origins[0], true);
    assertEquals(origins[3], "https://api.example.test");
  });

  it("refuses a cursor for a different hosted branch before listing files", async () => {
    let calls = 0;
    await withMockFetch(() => {
      calls++;
      return Promise.resolve(Response.json({
        data: ["a", "b"].map((id) => ({
          id,
          version_id: id,
          path: `knowledge/${id}.md`,
          content: "billing",
          type: "file",
          size: 7,
          updated_at: "2026-06-26T00:00:00.000Z",
        })),
        page_info: { self: null, first: null, next: null, prev: null },
      }));
    }, async () => {
      const context = { projectSlug: "acme", authToken: "fixture", branch: "one" };
      const first = await searchProjectKnowledge({ query: "billing", limit: 1 }, {}, context);
      const cursor = first.page_info.next!;
      assertEquals(typeof cursor, "string");
      await assertRejects(() =>
        searchProjectKnowledge({ cursor }, {}, { ...context, branch: "two" })
      );
      assertEquals(calls, 1);
    });
  });

  it("reports the knowledge scope entries that match no knowledge file", () => {
    const paths = ["knowledge/bosch-steam-oven.md", "knowledge/support/login.md"];

    assertEquals(
      findUnmatchedProjectKnowledgeScopeIncludes(["Some sentence that is not a path."], paths),
      ["Some sentence that is not a path."],
    );
    assertEquals(
      findUnmatchedProjectKnowledgeScopeIncludes("knowledge/manuals/**", paths),
      ["knowledge/manuals/**"],
    );
    assertEquals(
      findUnmatchedProjectKnowledgeScopeIncludes(
        ["knowledge/bosch-steam-oven.md", "knowledge/absent.md"],
        paths,
      ),
      ["knowledge/absent.md"],
    );
    assertEquals(
      findUnmatchedProjectKnowledgeScopeIncludes(["knowledge/support/**"], paths),
      [],
    );
    assertEquals(
      findUnmatchedProjectKnowledgeScopeIncludes("knowledge/support/login.md", paths),
      [],
    );
    assertEquals(findUnmatchedProjectKnowledgeScopeIncludes(undefined, paths), []);
    assertEquals(findUnmatchedProjectKnowledgeScopeIncludes(true, paths), []);
    assertEquals(findUnmatchedProjectKnowledgeScopeIncludes(false, paths), []);
    assertEquals(findUnmatchedProjectKnowledgeScopeIncludes([], paths), []);
    // Exclusions and excluded matches resolve to files, so neither is unmatched.
    assertEquals(
      findUnmatchedProjectKnowledgeScopeIncludes({ "knowledge/absent.md": false }, paths),
      [],
    );
    assertEquals(
      findUnmatchedProjectKnowledgeScopeIncludes(
        { "knowledge/support/**": true, "knowledge/support/login.md": false },
        paths,
      ),
      [],
    );
    // A manifest path the scope matcher rejects grants no entry either.
    assertEquals(
      findUnmatchedProjectKnowledgeScopeIncludes(["knowledge/absent.md"], [
        "../knowledge/absent.md",
      ]),
      ["knowledge/absent.md"],
    );
    assertEquals(Object.isFrozen(findUnmatchedProjectKnowledgeScopeIncludes([], paths)), true);
  });

  it("falls back to browse order and paginates local knowledge lookups", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "billing.md"),
        [
          "---",
          "type: runbook",
          "title: Billing",
          "---",
          "",
          "Billing content.",
        ].join("\n"),
      );
      await writeTextFile(
        join(projectDir, "knowledge", "login.md"),
        [
          "---",
          "type: runbook",
          "title: Login",
          "---",
          "",
          "Login content.",
        ].join("\n"),
      );
      const knowledge = projectKnowledge({ projectDir });
      const firstPage = await knowledge.lookup({ query: "zxqv yjkp", limit: 1 });

      assertEquals(firstPage.mode, "browse");
      assertEquals(firstPage.returned, 1);
      assertEquals(firstPage.total_matches, 2);
      assertEquals(typeof firstPage.page_info.next, "string");

      const secondPage = await knowledge.lookup({
        query: "zxqv yjkp",
        cursor: firstPage.page_info.next ?? undefined,
      });

      assertEquals(secondPage.mode, "browse");
      assertEquals(secondPage.page_info.self, firstPage.page_info.next);
      assertEquals(secondPage.returned, 1);
      assertEquals(secondPage.page_info.next, null);
      assertEquals(secondPage.data.map((item) => item.path), ["knowledge/login.md"]);
    });
  });

  it("normalizes blank and padded local lookup cursors", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "billing.md"),
        [
          "---",
          "type: runbook",
          "title: Billing",
          "---",
          "",
          "Billing content.",
        ].join("\n"),
      );
      await writeTextFile(
        join(projectDir, "knowledge", "login.md"),
        [
          "---",
          "type: runbook",
          "title: Login",
          "---",
          "",
          "Login content.",
        ].join("\n"),
      );

      const knowledge = projectKnowledge({ projectDir });
      const firstPage = await knowledge.lookup({ query: "zxqv yjkp", limit: 1 });
      const nextCursor = firstPage.page_info.next ?? "";

      const blankCursorPage = await knowledge.lookup({
        query: "zxqv yjkp",
        cursor: " \n\t ",
        limit: 1,
      });
      const paddedCursorPage = await knowledge.lookup({
        query: "zxqv yjkp",
        cursor: ` \n${nextCursor}\t `,
      });

      assertEquals(blankCursorPage.page_info.self, null);
      assertEquals(blankCursorPage.data.map((item) => item.path), ["knowledge/billing.md"]);
      assertEquals(paddedCursorPage.page_info.self, nextCursor);
      assertEquals(paddedCursorPage.data.map((item) => item.path), ["knowledge/login.md"]);
    });
  });

  it("does not expose malformed cursor contents", async () => {
    const knowledge = projectKnowledge({ projectDir: "." });
    const cursor = ` \n${btoa("private cursor <TOKEN>")}\t `;

    const error = await assertRejects(() => knowledge.lookup({ query: "billing", cursor }));

    assertInstanceOf(error, Error);
    assertStringIncludes(
      error.message,
      "Invalid knowledge lookup cursor: there are no further pages",
    );
    assertEquals(error.cause, undefined);
  });

  it("tells the model there is no next page and rejects an invented cursor", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "billing.md"),
        ["---", "title: Billing", "---", "", "Billing content."].join("\n"),
      );
      const searchKnowledge = createSearchKnowledgeTool({ projectDir });

      const lastPage = await searchKnowledge.execute({ query: "billing" });
      const error = await assertRejects(() =>
        searchKnowledge.execute({ query: "billing", cursor: "eyJzY2hlZHJpdmUiOiJub25lIn0" })
      );

      assertEquals(lastPage.returned, 1);
      assertEquals("next" in lastPage.page_info, false, "no next cursor to copy or imitate");
      assertInstanceOf(error, Error);
      assertStringIncludes(error.message, "Invalid knowledge lookup cursor");
      assertStringIncludes(error.message, "no further pages");
      assertStringIncludes(error.message, "answer from the passages you already have");
      assertStringIncludes(
        String(searchKnowledge.inputSchemaJson?.properties?.cursor?.description),
        "never write one",
      );
    });
  });

  it("does not expose type errors for non-string cursors", async () => {
    const input = {
      query: "billing",
      cursor: 1 as unknown as string,
    };
    const lookupError = await assertRejects(() =>
      projectKnowledge({ projectDir: "." }).lookup(input)
    );
    const searchError = await assertRejects(() =>
      searchProjectKnowledge(input, { projectDir: "." })
    );

    for (const error of [lookupError, searchError]) {
      assertInstanceOf(error, Error);
      assertStringIncludes(
        error.message,
        "Invalid knowledge lookup cursor: there are no further pages",
      );
      assertEquals(error.cause, undefined);
    }
  });

  it("creates a local search_knowledge tool for parity with hosted MCP", async () => {
    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "billing.md"),
        [
          "---",
          "type: runbook",
          "title: Billing escalation",
          "---",
          "",
          "Billing content.",
        ].join("\n"),
      );
      await writeTextFile(
        join(projectDir, "knowledge", "login.md"),
        [
          "---",
          "type: runbook",
          "title: Login",
          "---",
          "",
          "Login content.",
        ].join("\n"),
      );

      const searchKnowledge = createSearchKnowledgeTool({ projectDir });
      const firstPage = await searchKnowledge.execute({
        query: "zxqv yjkp",
        cursor: " \n\t ",
        limit: 1,
      });
      const result = await searchKnowledge.execute({
        query: "zxqv yjkp",
        cursor: ` \n${firstPage.page_info.next ?? ""}\t `,
      });

      assertEquals(searchKnowledge.id, "search_knowledge");
      assertEquals(searchKnowledge.display, undefined);
      assertEquals(searchKnowledge.inputSchemaJson?.properties?.query?.type, "string");
      assertEquals(firstPage.data.map((item) => item.path), ["knowledge/billing.md"]);
      assertEquals(result.page_info.self, firstPage.page_info.next);
      assertEquals(result.data.map((item) => item.path), ["knowledge/login.md"]);
    });
  });

  it("describes every search_knowledge input field, including the lookup_target path", () => {
    const schema = createSearchKnowledgeTool({ projectDir: "." }).inputSchemaJson;
    const undescribed: string[] = [];
    const visit = (node: unknown, path: string): void => {
      if (!node || typeof node !== "object") return;
      const properties = (node as { properties?: Record<string, unknown> }).properties ?? {};
      for (const [key, child] of Object.entries(properties)) {
        const fieldPath = path ? `${path}.${key}` : key;
        const description = (child as { description?: unknown }).description;
        if (typeof description !== "string" || description.trim().length < 20) {
          undescribed.push(fieldPath);
        }
        visit(child, fieldPath);
      }
    };
    visit(schema, "");

    assertEquals(undescribed, []);
    assertEquals(
      Object.keys(schema?.properties ?? {}).sort(),
      [
        "cursor",
        "limit",
        "lookup_target",
        "project_reference",
        "query",
        "shard_count",
        "shard_index",
      ],
    );
    assertEquals(schema?.properties?.lookup_target?.properties?.path?.type, "string");
  });

  it("looks up hosted OKF knowledge from the request-scoped project context", async () => {
    const requestedUrls: string[] = [];
    const result = await withMockFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      requestedUrls.push(url);
      assertEquals(new Headers(init?.headers).get("Authorization"), "Bearer tenant-token");

      const parsed = new URL(url);
      if (
        parsed.pathname === "/projects/acme/releases/release-1/files" &&
        parsed.searchParams.get("include_server_functions") === "true" &&
        parsed.searchParams.get("pattern") === "knowledge/**.md"
      ) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "file-1",
                version_id: "version-1",
                path: "knowledge/login-troubleshooting.md",
                content: [
                  "---",
                  "type: runbook",
                  "title: Login troubleshooting",
                  "description: Diagnose SSO failures after releases.",
                  "---",
                  "",
                  "# Login troubleshooting",
                ].join("\n"),
                type: "file",
                size: 128,
                updated_at: "2026-06-26T00:00:00.000Z",
              },
              {
                id: "file-2",
                version_id: "version-2",
                path: "app/page.tsx",
                content: "export default function Page() { return null; }",
                type: "file",
                size: 48,
                updated_at: "2026-06-26T00:00:00.000Z",
              },
            ],
            page_info: {
              self: null,
              first: null,
              next: null,
              prev: null,
            },
            release_id: "release-1",
            release_version: "1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ error: "unexpected request", url }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }, () =>
      runWithRequestContext(
        {
          projectSlug: "acme",
          projectId: "project-1",
          token: "tenant-token",
          productionMode: true,
          releaseId: "release-1",
        },
        () => createSearchKnowledgeTool().execute({ query: "sso release" }),
      ));

    assertEquals(result.mode, "search");
    assertEquals(result.returned, 1);
    assertEquals(result.data[0]?.path, "knowledge/login-troubleshooting.md");
    assertEquals(
      result.data[0]?.frontmatter.find((field) => field.key === "title")?.value,
      "Login troubleshooting",
    );
    assertEquals(requestedUrls.length, 1);
    assertStringIncludes(requestedUrls[0] ?? "", "/projects/acme/releases/release-1/files");
    assertEquals(new URL(requestedUrls[0]!).searchParams.get("pattern"), "knowledge/**.md");
  });

  it("looks up hosted OKF knowledge from the request-scoped environment context", async () => {
    const requestedUrls: string[] = [];
    const result = await withMockFetch(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      requestedUrls.push(url);

      const parsed = new URL(url);
      if (parsed.pathname === "/projects/acme/environments/Production/files") {
        assertEquals(parsed.searchParams.get("pattern"), "knowledge/**.md");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "file-1",
                version_id: "version-1",
                path: "knowledge/login-troubleshooting.md",
                content: [
                  "---",
                  "type: runbook",
                  "title: Login troubleshooting",
                  "description: Diagnose SSO failures after releases.",
                  "---",
                  "",
                  "# Login troubleshooting",
                ].join("\n"),
                type: "file",
                size: 128,
                updated_at: "2026-06-26T00:00:00.000Z",
              },
            ],
            page_info: { self: null, first: null, next: null, prev: null },
            environment_id: "environment-1",
            environment_name: "Production",
            release_id: "release-1",
            release_version: "1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ error: "unexpected request", url }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }, () =>
      runWithRequestContext(
        {
          projectSlug: "acme",
          projectId: "project-1",
          token: "tenant-token",
          productionMode: true,
          environmentName: "Production",
        },
        () => createSearchKnowledgeTool().execute({ query: "sso release" }),
      ));

    assertEquals(result.returned, 1, "the environment manifest yields the matching document");
    assertEquals(requestedUrls.length, 1, "the environment context issues a single files request");
    assertStringIncludes(
      requestedUrls[0] ?? "",
      "/projects/acme/environments/Production/files",
      "a production request without a release reads the requested environment",
    );
  });

  it("finds document-text passages with their page in a deployed environment's book", async () => {
    const book = [
      "---",
      'title: "moby-dick-100"',
      'description: "Parsed from moby-dick-100.pdf"',
      'resource: "uploads/moby-dick-100.pdf"',
      'tags: ["upload","pdf"]',
      "---",
      "",
      "# moby-dick-100",
      "",
      "<!-- page 51 -->",
      "",
      "The chapel was full of sailors and their wives and widows.",
      "",
      "<!-- page 52 -->",
      "",
      "Father Mapple climbed into his pulpit by a perpendicular side ladder, like those used " +
      "in mounting a ship from a boat at sea.",
      "",
      "<!-- page 86 -->",
      "",
      "Captain Bildad proposed the seven hundred and seventy-seventh lay, and Captain Peleg " +
      "put Ishmael down for the three hundredth lay.",
    ].join("\n");
    const result = await withMockFetch(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url).pathname === "/projects/acme/environments/production/files") {
        return Response.json({
          data: [{
            id: "file-1",
            version_id: "version-1",
            path: "knowledge/source-book.md",
            content: book,
            type: "file",
            size: book.length,
            updated_at: "2026-12-09T00:00:00.000Z",
          }],
          page_info: { self: null, first: null, next: null, prev: null },
          environment_id: "environment-1",
          environment_name: "production",
          release_id: "release-1",
          release_version: "1",
        });
      }
      return Response.json({ error: "unexpected request", url }, { status: 404 });
    }, () =>
      runWithRequestContext(
        {
          projectSlug: "acme",
          projectId: "project-1",
          token: "tenant-token",
          productionMode: true,
          environmentName: "production",
        },
        async () => {
          const search = createSearchKnowledgeTool();
          return [
            await search.execute({ query: "How does Father Mapple get up into his pulpit?" }),
            await search.execute({ query: "Bildad Peleg lay Ishmael" }),
          ];
        },
      ));

    const [pulpit, lay] = result;
    assertEquals(pulpit?.mode, "search", "document text matches, not browse order");
    assertEquals(pulpit?.data[0]?.matched_fields.includes("content"), true);
    assertEquals(pulpit?.data[0]?.passages?.[0]?.page, 52);
    assertStringIncludes(pulpit?.data[0]?.passages?.[0]?.text ?? "", "perpendicular side ladder");
    assertEquals(lay?.mode, "search");
    assertEquals(lay?.data[0]?.passages?.[0]?.page, 86);
    assertStringIncludes(lay?.data[0]?.passages?.[0]?.text ?? "", "three hundredth lay");
  });

  it("looks up hosted OKF knowledge from the request-scoped branch context", async () => {
    const requestedUrls: string[] = [];
    const result = await withMockFetch(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      requestedUrls.push(url);

      const parsed = new URL(url);
      if (parsed.pathname === "/projects/acme/files") {
        assertEquals(parsed.searchParams.get("pattern"), "knowledge/**.md");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "file-1",
                version_id: "version-1",
                path: "knowledge/login-troubleshooting.md",
                content: [
                  "---",
                  "type: runbook",
                  "title: Login troubleshooting",
                  "description: Diagnose SSO failures after releases.",
                  "---",
                  "",
                  "# Login troubleshooting",
                ].join("\n"),
                type: "file",
                size: 128,
                updated_at: "2026-06-26T00:00:00.000Z",
              },
            ],
            page_info: { self: null, first: null, next: null, prev: null },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ error: "unexpected request", url }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }, () =>
      runWithRequestContext(
        {
          projectSlug: "acme",
          projectId: "project-1",
          token: "tenant-token",
          productionMode: false,
          branch: "feature-x",
        },
        () => createSearchKnowledgeTool().execute({ query: "sso release" }),
      ));

    assertEquals(result.returned, 1, "the branch manifest yields the matching document");
    assertEquals(requestedUrls.length, 1, "the branch context issues a single files request");
    assertStringIncludes(
      requestedUrls[0] ?? "",
      "/projects/acme/files",
      "a non-production request reads the branch files endpoint",
    );
    assertEquals(
      new URL(requestedUrls[0] ?? "", "https://api.example.test").searchParams.get("ref"),
      "branch:feature-x",
      "a non-production request reads the requested branch",
    );
  });

  it("keeps the custom Markdown folder filter on every branch page", async () => {
    const requests: string[] = [];
    await withMockFetch((input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requests.push(url.searchParams.get("pattern") ?? "");
      const next = url.searchParams.has("cursor") ? null : "continue";
      return Promise.resolve(Response.json({
        data: [],
        page_info: { self: null, first: null, next, prev: null },
      }));
    }, () =>
      searchProjectKnowledge(
        { query: "policy" },
        { contentDir: "./docs/team notes/" },
        { projectSlug: "acme", authToken: "fixture", branch: "one" },
      ));
    assertEquals(requests, ["docs/team notes/**.md", "docs/team notes/**.md"]);
  });

  it("indexes project knowledge when requested explicitly", async () => {
    registerTestEmbeddingProvider();

    await withTempDir(async (projectDir) => {
      await mkdir(join(projectDir, "knowledge"), { recursive: true });
      await writeTextFile(
        join(projectDir, "knowledge", "login.md"),
        "Login troubleshooting content.",
      );

      const knowledge = projectKnowledge({
        projectDir,
        model: "test/demo",
      });

      await knowledge.index();
      await writeTextFile(
        join(projectDir, "knowledge", "billing.md"),
        "Billing troubleshooting content.",
      );
      const beforeRefresh = await knowledge.retrieve("billing");

      const indexPayload = JSON.parse(
        await Deno.readTextFile(join(projectDir, "data", "knowledge-index.json")),
      ) as { documents: Array<{ source: string }> };

      assertEquals(beforeRefresh.matches.length, 1);
      assertEquals(
        indexPayload.documents.map((document) => document.source),
        [join(projectDir, "knowledge", "login.md")],
      );

      await knowledge.index();

      const refreshedPayload = JSON.parse(
        await Deno.readTextFile(join(projectDir, "data", "knowledge-index.json")),
      ) as { documents: Array<{ source: string }> };

      assertEquals(
        refreshedPayload.documents.map((document) => document.source),
        [
          join(projectDir, "knowledge", "login.md"),
          join(projectDir, "knowledge", "billing.md"),
        ],
      );
    });
  });

  it("formats retrieved knowledge into a deterministic context block", () => {
    const context = formatKnowledgeContext([
      {
        documentId: "doc-1",
        title: "Runbook",
        source: "knowledge/runbook.md",
        type: "md",
        score: 0.9876,
        text: "Step one.\n\nStep two.",
      },
      {
        documentId: "doc-2",
        title: "Policy",
        source: "knowledge/policy.md",
        type: "md",
        score: 0.1234,
        text: "Use approved escalation paths.",
      },
    ]);

    assertEquals(
      context,
      [
        "[Runbook] (score: 0.99)",
        "Step one.\n\nStep two.",
        "",
        "---",
        "",
        "[Policy] (score: 0.12)",
        "Use approved escalation paths.",
      ].join("\n"),
    );
  });
});
