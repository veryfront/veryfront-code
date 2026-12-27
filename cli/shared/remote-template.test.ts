import "#veryfront/schemas/_test-setup.ts";

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "veryfront/errors";
import {
  extractTemplateTarball,
  loadRemoteTemplate,
  MAX_ARCHIVE_BYTES,
  parseGitHubRepository,
} from "./remote-template.ts";
import { buildTarball, paxRecord, TEMPLATE_ENTRIES } from "../test-utils/template-tarball.ts";

interface Call {
  url: string;
  init?: RequestInit;
}

function fakeFetch(
  respond: (url: string) => Response | Promise<Response>,
  calls: Call[] = [],
): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    return Promise.resolve(respond(url));
  }) as typeof fetch;
}

function catalog(entries: Array<Record<string, unknown>>): typeof fetch {
  return fakeFetch(() => Response.json({ data: entries, page_info: {} }));
}

const API = "https://api.example.test";

describe("cli/shared/remote-template", () => {
  describe("parseGitHubRepository", () => {
    it("accepts <owner>/<repo> and github.com URLs only", () => {
      assertEquals(parseGitHubRepository("veryfront/example"), {
        owner: "veryfront",
        repo: "example",
      });
      assertEquals(parseGitHubRepository("https://github.com/veryfront/example.git"), {
        owner: "veryfront",
        repo: "example",
      });
      assertEquals(parseGitHubRepository("agentic-case-processing-salesforce"), null);
      assertEquals(parseGitHubRepository("../etc"), null);
      assertEquals(parseGitHubRepository("veryfront/.."), null);
      assertEquals(parseGitHubRepository("https://gitlab.com/veryfront/example"), null);
      assertEquals(parseGitHubRepository("https://github.com/veryfront/example/tree/main"), null);
    });
  });

  describe("loadRemoteTemplate", () => {
    it("downloads <owner>/<repo> from GitHub without credentials", async () => {
      const archive = await buildTarball(TEMPLATE_ENTRIES);
      const calls: Call[] = [];
      const template = await loadRemoteTemplate("acme/triage", {
        githubFetch: fakeFetch(() => new Response(archive), calls),
        catalogFetch: fakeFetch(() => {
          throw new Error("a repository spec must not query the catalog");
        }),
      });

      assertEquals(calls.length, 1);
      assertEquals(calls[0]!.url, "https://codeload.github.com/acme/triage/tar.gz/HEAD");
      const headers = new Headers(calls[0]!.init?.headers);
      assertEquals(headers.has("authorization"), false);
      assertEquals(calls[0]!.init?.credentials, "omit");

      assertEquals(template.repository, "acme/triage");
      assertEquals(
        template.files.map((file) => file.path),
        ["package.json", ".gitignore", ".env.example", "agents/case-ingest.ts"],
      );
      assertEquals(new TextDecoder().decode(template.files[0]!.content), '{"name":"acme-triage"}');
      assertEquals(template.skippedLinks, ["CLAUDE.md", "docs"]);
      assertEquals(template.integrations, ["salesforce", "slack"]);
    });

    it("falls back to the template catalog for a slug and downloads its repository", async () => {
      const archive = await buildTarball(TEMPLATE_ENTRIES);
      const catalogCalls: Call[] = [];
      const githubCalls: Call[] = [];
      const template = await loadRemoteTemplate("case-triage", {
        apiUrl: API,
        catalogFetch: fakeFetch(
          () =>
            Response.json({
              data: [
                { slug: "case-triage-v2", coming_soon: false, repo_url: null },
                {
                  slug: "case-triage",
                  coming_soon: false,
                  repo_url: "https://github.com/acme/case-triage",
                },
              ],
            }),
          catalogCalls,
        ),
        githubFetch: fakeFetch(() => new Response(archive), githubCalls),
      });

      assertEquals(catalogCalls[0]!.url, `${API}/project-templates?limit=100`);
      assertEquals(new Headers(catalogCalls[0]!.init?.headers).has("authorization"), false);
      assertEquals(githubCalls[0]!.url, "https://codeload.github.com/acme/case-triage/tar.gz/HEAD");
      assertEquals(template.repository, "acme/case-triage");
      assertEquals(template.spec, "case-triage");
    });

    it("keeps TEMPLATE_NOT_FOUND for a slug the catalog does not list", async () => {
      const error = await assertRejects(() =>
        loadRemoteTemplate("blog", {
          apiUrl: API,
          starterNames: ["ai-agent", "minimal"],
          catalogFetch: catalog([
            { slug: "blog-starter", coming_soon: false, repo_url: null },
            { slug: "chat-with-your-docs", coming_soon: true, repo_url: null },
          ]),
          githubFetch: fakeFetch(() => {
            throw new Error("an unknown slug must not download anything");
          }),
        })
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "template-not-found");
      assertStringIncludes(error.message, 'Unknown template "blog"');
      assertStringIncludes(error.message, "ai-agent, minimal, blog-starter");
      assertEquals(error.message.includes("chat-with-your-docs"), false);
    });

    it("names the missing repository when a curated template has no repo_url", async () => {
      const error = await assertRejects(() =>
        loadRemoteTemplate("case-triage", {
          apiUrl: API,
          catalogFetch: catalog([{ slug: "case-triage", coming_soon: false }]),
        })
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "template-not-found");
      assertStringIncludes(error.message, "does not publish a public GitHub repository");
      assertStringIncludes(error.message, "--template <owner>/<repo>");
    });

    it("refuses a catalog repo_url that is not a GitHub repository", async () => {
      const error = await assertRejects(() =>
        loadRemoteTemplate("case-triage", {
          apiUrl: API,
          catalogFetch: catalog([
            { slug: "case-triage", coming_soon: false, repo_url: "https://evil.test/a/b" },
          ]),
        })
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "template-not-found");
    });

    it("reports an unreachable catalog as a network error", async () => {
      const error = await assertRejects(() =>
        loadRemoteTemplate("case-triage", {
          apiUrl: API,
          catalogFetch: () => Promise.reject(new TypeError("connection refused")),
        })
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "network-error");
      assertStringIncludes(error.message, "connection refused");
    });

    it("reports a missing or private repository as TEMPLATE_NOT_FOUND", async () => {
      const error = await assertRejects(() =>
        loadRemoteTemplate("acme/private", {
          githubFetch: fakeFetch(() => new Response("Not Found", { status: 404 })),
        })
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "template-not-found");
      assertStringIncludes(error.message, "acme/private");
    });

    it("refuses an archive larger than the download cap", async () => {
      const error = await assertRejects(() =>
        loadRemoteTemplate("acme/huge", {
          githubFetch: fakeFetch(() =>
            new Response("x", { headers: { "content-length": String(MAX_ARCHIVE_BYTES + 1) } })
          ),
        })
      );
      assertInstanceOf(error, VeryfrontError);
      assertStringIncludes(error.message, "larger than");
    });
  });

  describe("extractTemplateTarball", () => {
    for (
      const [label, path] of [
        ["a parent-directory segment", "repo-abc/../escape.txt"],
        ["a nested parent-directory segment", "repo-abc/app/../../escape.txt"],
        ["an absolute path", "/etc/passwd"],
        ["a second top-level directory", "other-root/escape.txt"],
        ["a .git directory", "repo-abc/.git/hooks/post-checkout"],
      ] as const
    ) {
      it(`rejects ${label}`, async () => {
        const archive = await buildTarball([
          { path: "repo-abc/README.md", content: "ok" },
          { path, content: "pwned" },
        ]);
        const error = await assertRejects(() => extractTemplateTarball(archive));
        assertInstanceOf(error, VeryfrontError);
        assertStringIncludes(error.message, "refused");
      });
    }

    it("rejects data that is not a gzipped tarball", async () => {
      const error = await assertRejects(() =>
        extractTemplateTarball(new TextEncoder().encode("<html>"))
      );
      assertInstanceOf(error, VeryfrontError);
      assertStringIncludes(error.message, "not a gzipped tar archive");
    });

    it("reads a pax path whose record length counts multi-byte characters", async () => {
      const longName = `${"é".repeat(55)}.txt`;
      const { files } = await extractTemplateTarball(
        await buildTarball([
          { path: "PaxHeader", type: "x", content: paxRecord("path", `repo-abc/${longName}`) },
          { path: "repo-abc/placeholder", content: "accent" },
          { path: "repo-abc/after.txt", content: "next" },
        ]),
      );
      assertEquals(files.map((file) => file.path), [longName, "after.txt"]);
    });

    it("keeps the executable bit and nothing else", async () => {
      const { files } = await extractTemplateTarball(
        await buildTarball([
          { path: "repo-abc/scripts/dev.sh", content: "#!/bin/sh\n", mode: 0o755 },
          { path: "repo-abc/README.md", content: "ok", mode: 0o4644 },
        ]),
      );
      assertEquals(files.map((file) => file.executable === true), [true, false]);
    });

    it("never returns a link", async () => {
      const { files, skippedLinks } = await extractTemplateTarball(
        await buildTarball([
          { path: "repo-abc/README.md", content: "ok" },
          { path: "repo-abc/secrets", type: "1", linkName: "../../.ssh" },
        ]),
      );
      assertEquals(files.map((file) => file.path), ["README.md"]);
      assertEquals(skippedLinks, ["secrets"]);
      assert(files.every((file) => file.content instanceof Uint8Array));
    });
  });
});
