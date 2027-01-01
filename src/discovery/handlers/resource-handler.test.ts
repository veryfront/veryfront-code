import "#veryfront/schemas/_test-setup.ts";
import { createMCPServer } from "#veryfront/mcp/server.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { resourceRegistry } from "#veryfront/resource/registry.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { discoverAll } from "../index.ts";

function definition(pattern?: string, enabled = true) {
  return `resource({
    pattern: ${JSON.stringify(pattern)},
    description: file,
    paramsSchema: defineSchema(v => v.object({ userId: v.string().optional() }))(),
    load: ({ userId }) => userId ?? file,
    mcp: { enabled: ${enabled} },
  })`;
}

async function discoverResources(files: Record<string, string>) {
  const { fs } = createMockAdapter();
  for (const [file, source] of Object.entries(files)) {
    await fs.writeFile(
      `/project/resources/${file}.ts`,
      `
      import { resource } from "veryfront/resource";
      import { defineSchema } from "veryfront/schemas";
      const file = ${JSON.stringify(file)};
      ${source}
    `,
    );
  }
  const result = await discoverAll({
    baseDir: "/project",
    resourceDirs: ["resources"],
    fsAdapter: fs,
    allowHostProjectCodeExecution: true,
  });
  assertEquals(result.errors, []);
  const server = createMCPServer({
    enabled: true,
    auth: { type: "none", allowUnauthenticated: true },
  });
  return (method: string, uri?: string) =>
    server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: uri ? { uri } : {},
    });
}

type RequestResource = Awaited<ReturnType<typeof discoverResources>>;

async function listResources(request: RequestResource) {
  const list = (await request("resources/list")).result as {
    resources: { name: string; uri: string }[];
  };
  return list.resources.map(({ name, uri }) => [name, uri]).sort();
}

async function assertRead(
  request: RequestResource,
  uri: string,
  expected: string,
) {
  const response = await request("resources/read", uri);
  assertEquals(response.error, undefined);
  assertEquals(response.result, {
    contents: [{ uri, mimeType: "application/json", text: JSON.stringify(expected) }],
  });
}

describe("MCP resource discovery", () => {
  afterEach(() => resourceRegistry.clear());
  afterAll(() => stopEsbuild());

  it("lists and reads declared URIs and derives paths only for omitted patterns", async () => {
    const request = await discoverResources({
      "opening-hours": `export default ${definition("restaurant://opening-hours")}`,
      "contact": `export default ${definition()}`,
      "literal": `export default ${definition("/resource_123_4")}`,
    });
    assertEquals(await listResources(request), [
      ["contact", "/contact"],
      ["literal", "/resource_123_4"],
      ["openingHours", "restaurant://opening-hours"],
    ]);
    await assertRead(request, "restaurant://opening-hours", "opening-hours");
    await assertRead(request, "/contact", "contact");
    await assertRead(request, "/opening-hours", "opening-hours");
  });

  it("advertises only the declared template and captures parameters on both paths", async () => {
    const request = await discoverResources({
      "people/[userId]": `export default ${definition("/users/:userId/profile")}`,
    });
    const list = (await request("resources/templates/list")).result as {
      resourceTemplates: { uriTemplate: string }[];
    };
    assertEquals(list.resourceTemplates.map((entry) => entry.uriTemplate), [
      "/users/{userId}/profile",
    ]);
    await assertRead(request, "/users/Jo%20Lee/profile", "Jo Lee");
    await assertRead(request, "/people/42", "42");
  });

  it("prefers declared templates over exact file paths", async () => {
    const request = await discoverResources({
      "users/me": `export default ${definition("restaurant://me")}`,
      "users/other": `export default ${definition()}`,
      "profile": `export default ${definition("/users/:userId")}`,
    });
    await assertRead(request, "/users/me", "me");
    await assertRead(request, "/users/other", "other");
  });

  it("serves same-named resources from separate folders", async () => {
    const request = await discoverResources({
      "menus/list": `export default ${definition("restaurant://menus")}`,
      "wine/list": `export default ${definition("restaurant://wine")}`,
    });
    assertEquals(await listResources(request), [
      ["menus::list", "restaurant://menus"],
      ["wine::list", "restaurant://wine"],
    ]);
    await assertRead(request, "restaurant://menus", "menus/list");
    await assertRead(request, "restaurant://wine", "wine/list");
  });

  it("preserves nested file names and distinct exports from one module", async () => {
    const request = await discoverResources({
      "menus/dinner-list": `export default ${definition()}`,
      "menus/index": `
        export const lunch = ${definition("restaurant://lunch")};
        export const drinks = ${definition("restaurant://drinks")};
      `,
    });
    assertEquals(await listResources(request), [
      ["menus::dinner-list", "/menus/dinner-list"],
      ["menus::drinks", "restaurant://drinks"],
      ["menus::lunch", "restaurant://lunch"],
    ]);
  });

  it("lists a resource once when a barrel re-exports it", async () => {
    const request = await discoverResources({
      "menus/list": `export const list = ${definition("restaurant://menus")}`,
      "menus/dinner-list": `export const dinnerList = ${definition()}`,
      "index": `
        export { list } from "./menus/list.ts";
        export { dinnerList } from "./menus/dinner-list.ts";
      `,
    });
    assertEquals(await listResources(request), [
      ["menus::dinner-list", "/menus/dinner-list"],
      ["menus::list", "restaurant://menus"],
    ]);
  });

  it("keeps an index resource that shares a nested file's name", async () => {
    const request = await discoverResources({
      "menus/dinner_list": `export const dinner_list = ${definition()}`,
      "index": `export const dinner_list = ${definition("restaurant://dinner")}`,
    });
    assertEquals(await listResources(request), [
      ["dinner_list", "restaurant://dinner"],
      ["menus::dinner_list", "/menus/dinner_list"],
    ]);
    const response = await request("resources/read", "restaurant://dinner");
    assertEquals(response.error, undefined);
  });

  it("keeps disabled resources hidden at both addresses", async () => {
    const request = await discoverResources({
      "private": `export default ${definition("restaurant://private", false)}`,
    });
    assertEquals(await listResources(request), []);
    for (const uri of ["restaurant://private", "/private"]) {
      const response = await request("resources/read", uri);
      assertEquals(response.error?.message, `Resource not found: ${uri}`);
    }
  });
});
