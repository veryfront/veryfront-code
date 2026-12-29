import "#veryfront/schemas/_test-setup.ts";

import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseCliArgs } from "#cli/shared/args";
import type { ResolvedConfig } from "#cli/shared/config";
import type { ParsedArgs } from "#cli/shared/types";
import {
  listEnvironments,
  mintEnvironmentAccessToken,
  parseEnvironmentListArgs,
  parseEnvironmentTokenArgs,
} from "./command.ts";

const config: ResolvedConfig = {
  apiUrl: "https://control.example.test/api",
  apiToken: "test-api-key",
  projectSlug: "configured-project",
};

describe("veryfront env list", () => {
  for (
    const [flags, sortParams] of [
      [[], {}],
      [["--sort", "name"], { sort_by: "name", sort_order: "asc" }],
      [["--sort", "updated"], { sort_by: "updated_at", sort_order: "desc" }],
      [["--sort", "updated", "--order", "asc"], { sort_by: "updated_at", sort_order: "asc" }],
      [["--sort", "name", "--order", "desc"], { sort_by: "name", sort_order: "desc" }],
      [["--order", "desc"], { sort_by: "name", sort_order: "desc" }],
      [["--order", "asc"], { sort_by: "name", sort_order: "asc" }],
    ] as const
  ) {
    it(`sends the sort parameters for ${flags.join(" ") || "no flags"} on every page`, async () => {
      const result = parseEnvironmentListArgs(parseCliArgs(["env", "list", ...flags]));
      assert(result.success);
      const requests: unknown[] = [];
      await listEnvironments(result.data, {
        resolveConfig: () => Promise.resolve(config),
        createListClient: () => ({
          get<T>(_path: string, params?: Record<string, string>): Promise<T> {
            requests.push(params);
            const next = requests.length === 1 ? "page-2" : null;
            return Promise.resolve({ data: [], page_info: { next } } as T);
          },
        }),
      });
      const expected = { limit: "100", ...sortParams };
      assertEquals(requests, [expected, { ...expected, cursor: "page-2" }]);
    });
  }

  it("parses an exact name and rejects a missing value", () => {
    const result = parseEnvironmentListArgs(parseCliArgs(["env", "list", "--name", "preview"]));
    assertEquals(result.success && result.data.name, "preview");
    assertEquals(parseEnvironmentListArgs(parseCliArgs(["env", "list", "--name"])).success, false);
  });

  it("parses --private and --public and refuses both together", () => {
    const privateOnly = parseEnvironmentListArgs(parseCliArgs(["env", "list", "--private"]));
    assertEquals(privateOnly.success && privateOnly.data.private, true);
    const publicOnly = parseEnvironmentListArgs(parseCliArgs(["env", "list", "--public"]));
    assertEquals(publicOnly.success && publicOnly.data.public, true);
    assertEquals(
      parseEnvironmentListArgs(parseCliArgs(["env", "list", "--private", "--public"])).success,
      false,
    );
  });

  it("combines a visibility flag with --search", () => {
    const parsed = parseCliArgs(["env", "list", "--public", "--search", "prev"]);
    const result = parseEnvironmentListArgs(parsed);
    assertEquals(result.success && result.data, { public: true, search: "prev" });
  });
});

describe("veryfront env token", () => {
  it("requires an environment name", () => {
    const result = parseEnvironmentTokenArgs({ _: ["env", "token"] } as ParsedArgs);

    assertEquals(result.success, false);
  });

  it("resolves the selected project before exchanging for its environment", async () => {
    const calls: unknown[] = [];

    const credential = await mintEnvironmentAccessToken(
      { environment: "staging", projectReference: "selected-project" },
      {
        resolveConfig: () => Promise.resolve(config),
        createControlPlane: (resolvedConfig) => {
          calls.push({
            kind: "config",
            projectSlug: resolvedConfig.projectSlug,
            projectId: resolvedConfig.projectId,
          });
          return {
            getProject(reference) {
              calls.push({ kind: "project", reference });
              return Promise.resolve({ id: "project-id", slug: "selected-project" });
            },
            createEnvironmentAccessToken(target) {
              calls.push({ kind: "token", target });
              return Promise.resolve({ accessToken: "bound-token", expiresIn: 300 });
            },
          };
        },
      },
    );

    assertEquals(credential, { accessToken: "bound-token", expiresIn: 300 });
    assertEquals(calls, [
      { kind: "config", projectSlug: "selected-project", projectId: undefined },
      { kind: "project", reference: "selected-project" },
      {
        kind: "token",
        target: { projectId: "project-id", environmentName: "staging" },
      },
    ]);
  });

  it("prefers the linked project id when --project is omitted", async () => {
    const projectReferences: string[] = [];

    await mintEnvironmentAccessToken(
      { environment: "production" },
      {
        resolveConfig: () =>
          Promise.resolve({
            ...config,
            projectId: "linked-project-id",
          }),
        createControlPlane: () => ({
          getProject(reference) {
            projectReferences.push(reference);
            return Promise.resolve({ id: "configured-id", slug: reference });
          },
          createEnvironmentAccessToken: () =>
            Promise.resolve({ accessToken: "bound-token", expiresIn: 300 }),
        }),
      },
    );

    assertEquals(projectReferences, ["linked-project-id"]);
  });
});
