import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createProjectScopedMcpUrl } from "./project-scoped-mcp-url.ts";

describe("agent/service/project-scoped-mcp-url", () => {
  it("returns the API URL unchanged without a project", () => {
    for (const projectId of [undefined, null, "", "   "]) {
      assertEquals(
        createProjectScopedMcpUrl("https://api.example.com/mcp", projectId),
        "https://api.example.com/mcp",
      );
    }
  });

  it("returns an unparseable URL unchanged", () => {
    assertEquals(createProjectScopedMcpUrl("not a url", "p1"), "not a url");
  });

  it("scopes a bare MCP URL to the project", () => {
    assertEquals(
      createProjectScopedMcpUrl("https://api.example.com/mcp", "p1"),
      "https://api.example.com/projects/p1/mcp",
    );
    assertEquals(
      createProjectScopedMcpUrl("https://api.example.com/mcp/", " p1 "),
      "https://api.example.com/projects/p1/mcp",
    );
  });

  it("keeps a base path in front of the project segment", () => {
    assertEquals(
      createProjectScopedMcpUrl("https://api.example.com/v1/mcp", "p1"),
      "https://api.example.com/v1/projects/p1/mcp",
    );
    assertEquals(
      createProjectScopedMcpUrl("https://api.example.com/v1//", "p1"),
      "https://api.example.com/v1/projects/p1/mcp",
    );
  });

  it("replaces an existing project segment instead of nesting it", () => {
    assertEquals(
      createProjectScopedMcpUrl("https://api.example.com/v1/projects/old/mcp", "new"),
      "https://api.example.com/v1/projects/new/mcp",
    );
  });

  it("keeps a projects segment that is not a single trailing id", () => {
    assertEquals(
      createProjectScopedMcpUrl("https://api.example.com/projects/a/b/mcp", "p1"),
      "https://api.example.com/projects/a/b/projects/p1/mcp",
    );
  });

  it("encodes the project id and keeps the query string", () => {
    assertEquals(
      createProjectScopedMcpUrl("https://api.example.com/mcp?x=1", "a/b c"),
      "https://api.example.com/projects/a%2Fb%20c/mcp?x=1",
    );
  });
});
