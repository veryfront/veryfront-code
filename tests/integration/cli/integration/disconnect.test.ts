import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertInstanceOf, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { IntegrationApiError } from "veryfront/integrations";
import { parseCliArgs } from "#cli/shared/args";
import { setJsonMode } from "#cli/shared/json-output";
import { handleIntegrationCommand } from "../../../../cli/commands/integration/handler.ts";

describe("integration disconnect", () => {
  const project = { id: "11111111-1111-4111-8111-111111111111", slug: "explicit" };
  const connection = "22222222-2222-4222-8222-222222222222";
  const deletionPath = `/v1/projects/${project.id}/integrations/github/connections/${connection}`;
  for (
    const { json, scope, status, revoked } of [
      { json: false, scope: undefined, status: 200, revoked: false },
      { json: false, scope: "project", status: 200, revoked: true },
      { json: true, scope: "project", status: 200, revoked: false },
      { json: false, scope: "project", status: 403, revoked: undefined },
      { json: false, scope: undefined, status: 404, revoked: undefined },
    ] as const
  ) {
    it(`sends one DELETE (scope=${scope ?? "user"}, json=${json}, HTTP ${status})`, async () => {
      const requests: string[] = [];
      const output: string[] = [];
      const prior = console.log;
      console.log = (value) => output.push(String(value));
      setJsonMode(json);
      try {
        await withMockFetch((input, init) => {
          const url = new URL(String(input));
          const { method = "GET" } = observeFetchRequestInit(init);
          requests.push(`${method} ${url.pathname}${url.search}`);
          if (url.pathname === `/v1/projects/${project.slug}`) {
            return Promise.resolve(Response.json(project));
          }
          if (url.pathname === "/v1/integration-tools") {
            return Promise.resolve(
              Response.json({ tools: [] }, { headers: { "x-veryfront-project-id": project.id } }),
            );
          }
          if (url.pathname !== deletionPath) throw new Error("Unexpected request");
          return Promise.resolve(
            status !== 200
              ? Response.json({}, { status })
              : Response.json({ ok: true, provider_revoked: revoked }),
          );
        }, async () => {
          const run = () =>
            handleIntegrationCommand(
              parseCliArgs([
                "integration",
                "disconnect",
                "github",
                "--connection",
                connection,
                "--project",
                project.slug,
                ...(scope ? ["--scope", scope] : []),
                ...(json ? ["--json"] : []),
              ]),
              {
                resolveConfig: (_dir, env) => {
                  assertEquals(env?.projectSlug, project.slug);
                  return Promise.resolve({
                    apiUrl: "https://api.example.test/v1",
                    apiToken: "synthetic-token",
                    projectSlug: project.slug,
                  });
                },
                registerSignals: () => () => {},
              },
            );
          if (status !== 200) {
            const error = await assertRejects(run, IntegrationApiError, String(status));
            assertInstanceOf(error, IntegrationApiError);
            assertEquals(error.httpStatus, status);
            assertEquals(error.exitCode ?? 1, 1);
            assertEquals(output, []);
          } else {
            await run();
            const warning = revoked
              ? ""
              : "  Provider revocation unconfirmed. Check access in your provider account.";
            assertEquals(output, [
              json
                ? JSON.stringify(
                  {
                    success: true,
                    command: "integration",
                    data: { id: connection, status: "deleted", providerRevoked: revoked },
                  },
                  null,
                  2,
                )
                : `github  ${connection}  ${scope ?? "user"}  deleted${warning}`,
            ]);
          }
        });
        assertEquals(requests, [
          `GET /v1/projects/${project.slug}`,
          "GET /v1/integration-tools?limit=1",
          `DELETE ${deletionPath}?scope=${scope ?? "user"}`,
        ]);
      } finally {
        console.log = prior;
        setJsonMode(false);
      }
    });
  }
});
