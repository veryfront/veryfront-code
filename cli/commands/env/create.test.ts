import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  readVeryfrontApiResponse,
  type TransportRequestInit,
} from "#veryfront/platform/adapters/veryfront-api-transport.ts";
import { parseCliArgs } from "#cli/shared/args";
import { setJsonMode } from "../../shared/json-output.ts";
import { handleEnvCommand } from "./handler.ts";
import { envHelp } from "./command-help.ts";

const environment = {
  id: "env-id",
  name: "preview",
  project_id: "linked-id",
  protected: true,
  domains: [],
  environment_variables: [],
};
function testControlPlane(response = () => Response.json(environment, { status: 201 })) {
  const requests: { path: string; init?: TransportRequestInit }[] = [];
  const configs: { projectId?: string; projectSlug?: string }[] = [];
  return {
    requests,
    configs,
    dependencies: {
      resolveConfig: () =>
        Promise.resolve({
          apiUrl: "https://control.example.test",
          apiToken: "test-key",
          projectSlug: "configured",
          projectId: "linked-id",
        }),
      createApiConfig: (config: { projectId?: string; projectSlug?: string }) => {
        configs.push(config);
        return {
          transport: {
            request(path: string, init?: TransportRequestInit) {
              requests.push({ path, init });
              return readVeryfrontApiResponse(
                response(),
                init ?? {},
                `https://control.example.test${path}`,
              );
            },
          },
        };
      },
    },
  };
}

async function capture(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = log;
    setJsonMode(false);
  }
  return lines;
}

describe("veryfront env create", () => {
  for (const project of [undefined, "selected-project"]) {
    it(`sends one named create request for ${project ?? "the linked project"} with an idempotency key`, async () => {
      const { requests, configs, dependencies } = testControlPlane();
      const flags = project ? ["--project", project] : [];
      const lines = await capture(() =>
        handleEnvCommand(parseCliArgs(["env", "create", "preview", ...flags]), dependencies)
      );
      assertEquals(lines, ["preview  env-id"]);
      assertEquals(requests.length, 1);
      const request = requests[0]!;
      assertEquals(request.path, `/projects/${project ?? "linked-id"}/environments`);
      assertEquals(configs[0]?.projectId, project ? undefined : "linked-id");
      assertEquals(configs[0]?.projectSlug, project ?? "configured");
      assertEquals(request.init?.method, "POST");
      assertEquals(JSON.parse(String(request.init?.body)), { name: "preview" });
      assertMatch(
        new Headers(request.init?.headers).get("Idempotency-Key") ?? "",
        /^env-create:[0-9a-f-]{36}$/,
      );
    });
  }

  it("returns the API environment object in the JSON envelope", async () => {
    const { dependencies } = testControlPlane();
    setJsonMode(true);
    const lines = await capture(() =>
      handleEnvCommand(parseCliArgs(["env", "create", "preview", "--json"]), dependencies)
    );
    assertEquals(lines.length, 1);
    assertEquals(JSON.parse(lines[0]!), { success: true, command: "env", data: { environment } });
  });

  for (const names of [[], [""], ["   "], ["preview", "extra"]]) {
    it(`rejects invalid positional names ${JSON.stringify(names)} before config or HTTP`, async () => {
      let resolved = false;
      const { requests, dependencies } = testControlPlane();
      const error = await assertRejects(() =>
        handleEnvCommand(parseCliArgs(["env", "create", ...names]), {
          ...dependencies,
          resolveConfig: () => {
            resolved = true;
            throw new Error("Unexpected resolution");
          },
        })
      );
      assertEquals((error as { exitCode?: number }).exitCode, 2);
      assertEquals(resolved, false);
      assertEquals(requests, []);
    });
  }

  it("reports a 400 problem detail without retrying", async () => {
    const { requests, dependencies } = testControlPlane(() =>
      Response.json({
        slug: "bad-request",
        title: "Bad request",
        status: 400,
        detail: "Environment name is invalid",
      }, { status: 400, headers: { "content-type": "application/problem+json" } })
    );
    const error = await assertRejects(() =>
      handleEnvCommand(parseCliArgs(["env", "create", "invalid!"]), dependencies)
    );
    assertStringIncludes(String(error), "Environment name is invalid");
    assertEquals(requests.length, 1);
  });

  it("preserves API suggestions and project token guidance on a 403", async () => {
    const { requests, dependencies } = testControlPlane(() =>
      Response.json({
        slug: "forbidden",
        title: "Forbidden",
        status: 403,
        detail: "No access",
        suggestion: "Ask an owner.",
      }, { status: 403, headers: { "content-type": "application/problem+json" } })
    );
    const error = await assertRejects(() =>
      handleEnvCommand(parseCliArgs(["env", "create", "preview"]), {
        ...dependencies,
        resolveConfig: async () => ({
          ...await dependencies.resolveConfig(),
          apiTokenSource: "env-file" as const,
        }),
      })
    );
    assertStringIncludes(String(error), "No access. Ask an owner.");
    assertStringIncludes(String(error), "VERYFRONT_API_TOKEN was loaded from a project .env file");
    assertStringIncludes(String(error), "veryfront login");
    assertEquals(requests.length, 1);
  });

  it("registers create in help and examples", () => {
    assertEquals(envHelp.subcommands?.includes("create"), true);
    assertStringIncludes(envHelp.usage, "create");
    assertEquals(envHelp.examples?.includes("veryfront env create preview"), true);
  });
});
