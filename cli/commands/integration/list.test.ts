import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { parseCliArgs } from "#cli/shared/args";
import { INTEGRATION_SUBCOMMANDS, parseIntegrationArgs } from "./command.ts";
import { handleIntegrationCommand } from "./handler.ts";

describe("integration list category filter", () => {
  const defaults = { sort_by: "name", sort_order: "asc", limit: "100" };
  for (
    const [flags, filters] of [
      [[], {}],
      [["--category", "communication"], { category: "communication" }],
      [["--category", "dev-2", "--search", "git"], { category: "dev-2", search: "git" }],
    ] as const
  ) {
    it(`sends the catalog query on every page for integration list ${flags.join(" ")}`, async () => {
      const project = { id: "11111111-1111-4111-8111-111111111111", slug: "fixture" };
      const queries: Record<string, string>[] = [];
      await withMockFetch(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/projects/fixture") return Response.json(project);
        if (url.pathname === "/v1/integration-tools") {
          return Response.json({ tools: [] }, {
            headers: { "x-veryfront-project-id": project.id },
          });
        }
        assertEquals(url.pathname, "/v1/integrations");
        queries.push(Object.fromEntries(url.searchParams));
        return Response.json({
          data: [],
          page_info: { next: queries.length === 1 ? "page2" : null },
        });
      }, () =>
        handleIntegrationCommand(parseCliArgs(["integration", "list", ...flags]), {
          resolveConfig: () =>
            Promise.resolve({
              apiUrl: "https://api.example.test/v1",
              apiToken: "synthetic-token",
              projectSlug: project.slug,
            }),
        }));
      assertEquals(queries, [{ ...defaults, ...filters }, {
        ...defaults,
        ...filters,
        cursor: "page2",
      }]);
    });
  }

  it("accepts a category matching a command name before the command", () => {
    const args = parseCliArgs(["--category", "deploy", "integration", "list"]);
    assertEquals(args._, ["integration", "list"]);
    assertEquals(args.category, "deploy");
  });

  it("rejects missing and malformed category names", () => {
    for (const value of ["", "Communication", "dev_tools", "a,b", "two words"]) {
      assertEquals(
        parseIntegrationArgs(parseCliArgs(["integration", "list", "--category", value])).success,
        false,
      );
    }
    assertEquals(
      parseIntegrationArgs(parseCliArgs(["integration", "list", "--category"])).success,
      false,
    );
  });

  for (const operation of INTEGRATION_SUBCOMMANDS) {
    if (operation === "list") continue;
    it(`rejects --category on integration ${operation} before project lookup`, async () => {
      const target = operation === "call" ? "github__read" : "github";
      const args = parseCliArgs(["integration", operation, target, "--category", "communication"]);
      await assertRejects(
        () =>
          handleIntegrationCommand(args, {
            resolveConfig: () => {
              throw new Error("unexpected project lookup");
            },
          }),
        Error,
        "--category is not supported by this integration operation",
      );
    });
  }
});
