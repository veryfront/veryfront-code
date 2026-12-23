import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createAgentServiceRemoteMcpConfig,
  createProjectScopedMcpUrl,
  defaultAgentServiceMcpServers,
} from "./mcp-server-config.ts";

it("defaultAgentServiceMcpServers enables first-party MCP servers", () => {
  assertEquals(defaultAgentServiceMcpServers(), [{ kind: "veryfront-api" }]);
});

it("createAgentServiceRemoteMcpConfig builds Veryfront API MCP config", async () => {
  let projectId = "project-1";
  const config = createAgentServiceRemoteMcpConfig({
    server: { kind: "veryfront-api" },
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    getProjectId: () => projectId,
  });
  assertEquals(config?.id, "veryfront-mcp");
  assertEquals(config?.listMeta, undefined);
  assertEquals(
    typeof config?.endpoint === "function" ? await config.endpoint() : config?.endpoint,
    "https://api.example/projects/project-1/mcp",
  );
  projectId = "project-2";
  assertEquals(
    typeof config?.endpoint === "function" ? await config.endpoint() : config?.endpoint,
    "https://api.example/projects/project-2/mcp",
  );
  assertEquals(
    typeof config?.headers === "function" ? await config.headers() : config?.headers,
    {
      Authorization: "Bearer token-1",
    },
  );
  assertEquals(
    typeof config?.headers === "function"
      ? await config.headers({ authToken: "run-token-1" })
      : config?.headers,
    {
      Authorization: "Bearer token-1",
    },
  );

  assertEquals(
    createAgentServiceRemoteMcpConfig({
      server: { kind: "veryfront-api", id: "veryfront-child" },
      authToken: "token-1",
      apiMcpUrl: "https://api.example/mcp",
      defaultSourceId: "veryfront-mcp-fork",
    })?.id,
    "veryfront-child",
  );
});

describe("createProjectScopedMcpUrl", () => {
  it("normalizes long trailing slashes and preserves nested path segments", () => {
    assertEquals(
      createProjectScopedMcpUrl("https://api.example/prefix" + "/".repeat(10000), "new"),
      "https://api.example/prefix/projects/new/mcp",
    );
    assertEquals(
      createProjectScopedMcpUrl("https://api.example/prefix/projects/old/mcp/", "new"),
      "https://api.example/prefix/projects/new/mcp",
    );
    assertEquals(
      createProjectScopedMcpUrl("https://api.example/projects/nested/child/mcp", "new"),
      "https://api.example/projects/nested/child/projects/new/mcp",
    );
    assertEquals(
      createProjectScopedMcpUrl("https://api.example/projects//mcp", "new"),
      "https://api.example/projects/projects/new/mcp",
    );
  });
  it("normalizes and replaces the project segment", () => {
    assertEquals(
      createProjectScopedMcpUrl("https://api.example", " project/1 "),
      "https://api.example/projects/project%2F1/mcp",
    );
    assertEquals(
      createProjectScopedMcpUrl("https://api.example/projects/old/mcp", "new"),
      "https://api.example/projects/new/mcp",
    );
    assertEquals(
      createProjectScopedMcpUrl("https://api.example/mcp", "  "),
      "https://api.example/mcp",
    );
    assertEquals(
      createProjectScopedMcpUrl(
        "https://api.example/mcp/?environment=staging",
        "project-1",
      ),
      "https://api.example/projects/project-1/mcp?environment=staging",
    );
    assertEquals(
      createProjectScopedMcpUrl("not an absolute URL", "project-1"),
      "not an absolute URL",
    );
  });
});

it("createAgentServiceRemoteMcpConfig builds generic MCP config without dropping options", () => {
  const headers = { Authorization: "Bearer external-token" };
  assertEquals(
    createAgentServiceRemoteMcpConfig({
      server: {
        id: "linear",
        endpoint: "https://linear.example/mcp",
        headers,
        listMethod: "tools/list",
        callMethod: "tools/call",
      },
      authToken: "token-1",
      apiMcpUrl: "https://api.example/mcp",
    }),
    {
      id: "linear",
      endpoint: "https://linear.example/mcp",
      headers,
      listMethod: "tools/list",
      callMethod: "tools/call",
    },
  );
});

it("createAgentServiceRemoteMcpConfig gates Studio MCP by client profile", async () => {
  const blockedConfig = createAgentServiceRemoteMcpConfig({
    server: { kind: "veryfront-studio" },
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: {
      id: "veryfront-cli",
      type: "cli",
      trusted: true,
      capabilities: [],
    },
    getProjectId: () => "project-1",
  });
  assertEquals(blockedConfig, null);

  let projectId = "project-1";
  const allowedConfig = createAgentServiceRemoteMcpConfig({
    server: { kind: "veryfront-studio" },
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: {
      id: "veryfront-studio",
      type: "web",
      trusted: true,
      capabilities: ["ui_panels"],
    },
    conversationId: "conversation-1",
    getProjectId: () => projectId,
  });

  assertEquals(allowedConfig?.id, "studio-mcp");
  assertEquals(allowedConfig?.endpoint, "https://studio.example/mcp");
  projectId = "project-2";
  const headers = typeof allowedConfig?.headers === "function"
    ? await allowedConfig.headers()
    : allowedConfig?.headers;
  assertEquals(headers, {
    Authorization: "Bearer token-1",
    "x-conversation-id": "conversation-1",
    "x-project-id": "project-2",
  });
});

it("createAgentServiceRemoteMcpConfig forwards the request's workspace tabs to Studio MCP", async () => {
  const studioHeaders = async (studioTabs?: { href: string; active: boolean }[]) => {
    const config = createAgentServiceRemoteMcpConfig({
      server: { kind: "veryfront-studio" },
      authToken: "token-1",
      apiMcpUrl: "https://api.example/mcp",
      studioMcpUrl: "https://studio.example/mcp",
      clientProfile: {
        id: "veryfront-studio",
        type: "web",
        trusted: true,
        capabilities: ["ui_panels"],
      },
      getProjectId: () => "project-1",
      ...(studioTabs === undefined ? {} : { studioTabs }),
    });
    return typeof config?.headers === "function" ? await config.headers() : config?.headers;
  };

  const tabs = [{ href: "/projects/acme/schedules", active: true }];
  assertEquals(await studioHeaders(tabs), {
    Authorization: "Bearer token-1",
    "x-project-id": "project-1",
    "x-studio-context": JSON.stringify({ layout: { tabs } }),
  });
  // A run that carried no tab strip must not send the header at all: Studio reads its absence
  // as "no page on screen", which is what studio_current_location should then report.
  for (const absent of [undefined, []]) {
    assertEquals(await studioHeaders(absent), {
      Authorization: "Bearer token-1",
      "x-project-id": "project-1",
    });
  }
});

it("createAgentServiceRemoteMcpConfig marks Studio project references resolved only when asked", async () => {
  const studioHeaders = async (studioProjectReferencesResolved?: boolean) => {
    const config = createAgentServiceRemoteMcpConfig({
      server: { kind: "veryfront-studio" },
      authToken: "token-1",
      apiMcpUrl: "https://api.example/mcp",
      studioMcpUrl: "https://studio.example/mcp",
      clientProfile: {
        id: "veryfront-studio",
        type: "web",
        trusted: true,
        capabilities: ["ui_panels"],
      },
      getProjectId: () => "project-1",
      ...(studioProjectReferencesResolved === undefined ? {} : { studioProjectReferencesResolved }),
    });
    return typeof config?.headers === "function" ? await config.headers() : config?.headers;
  };

  assertEquals(await studioHeaders(true), {
    Authorization: "Bearer token-1",
    "x-project-id": "project-1",
    "x-veryfront-project-references": "resolved",
  });
  for (const resolved of [undefined, false]) {
    assertEquals(await studioHeaders(resolved), {
      Authorization: "Bearer token-1",
      "x-project-id": "project-1",
    });
  }

  // The flag never reaches another MCP server.
  const apiConfig = createAgentServiceRemoteMcpConfig({
    server: { kind: "veryfront-api" },
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    getProjectId: () => "project-1",
    studioProjectReferencesResolved: true,
  });
  const apiHeaders = typeof apiConfig?.headers === "function"
    ? await apiConfig.headers()
    : apiConfig?.headers;
  assertEquals(apiHeaders, { Authorization: "Bearer token-1" });
});
