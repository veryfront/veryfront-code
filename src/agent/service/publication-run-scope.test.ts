import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { BrokerIngressError } from "./broker-ingress.ts";
import { resolveManagedBrokerRunScope } from "./publication-run-scope.ts";

type Ingress = Parameters<typeof resolveManagedBrokerRunScope>[0];

const binding = {
  accountId: "account-1",
  publicationId: "publication-1",
  publicationAccessKey: "access-1",
  executionProjectId: "home-project",
  sourceProjectId: "source-project",
  releaseId: "release-1",
  agentId: "agent-1",
  requestedByUserId: "user-1",
};

function ingress(options: {
  sourceProjectId?: string;
  agentEntrypoint?: string;
  agentSource?: { type: string; releaseId?: string };
  binding?: Record<string, string>;
  requestedByUserId?: string | null;
} = {}): Ingress {
  return {
    executor: {
      run: {
        project: { projectId: "home-project" },
        agentId: "agent-1",
        requestedByUserId: options.requestedByUserId === undefined
          ? "user-1"
          : options.requestedByUserId,
      },
      ...(options.sourceProjectId ? { sourceProject: { projectId: options.sourceProjectId } } : {}),
      ...(options.agentEntrypoint ? { agentEntrypoint: options.agentEntrypoint } : {}),
      agentSource: options.agentSource ?? { type: "release", releaseId: "release-1" },
    },
    privateAuthority: options.binding ? { accountAgentPublication: options.binding } : {},
  } as unknown as Ingress;
}

const publication = (overrides: Record<string, string> = {}) =>
  ingress({
    sourceProjectId: "source-project",
    agentEntrypoint: "agents/support.ts",
    binding: { ...binding, ...overrides },
  });

function assertDenied(fn: () => unknown): void {
  const error = assertThrows(fn, BrokerIngressError) as BrokerIngressError;
  assertEquals(error.status, 403);
  assertEquals(error.errorCode, "BROKER_INGRESS_SCOPE_DENIED");
}

describe("agent/service/publication-run-scope", () => {
  it("keeps the project scope for an agent from the run's own project", () => {
    for (const enabled of [true, false]) {
      assertEquals(resolveManagedBrokerRunScope(ingress(), enabled), {
        scopeKind: "project",
        projectId: "home-project",
      });
    }
  });

  it("keeps the project scope for a cross-project source without an exact entrypoint", () => {
    const scope = resolveManagedBrokerRunScope(
      ingress({ sourceProjectId: "source-project" }),
      false,
    );
    assertEquals(scope, { scopeKind: "project", projectId: "home-project" });
  });

  it("returns a frozen publication scope for an exactly bound publication run", () => {
    const scope = resolveManagedBrokerRunScope(publication(), true);
    assertEquals(scope, {
      scopeKind: "account-agent-publication",
      projectId: "home-project",
      accountId: "account-1",
      publicationId: "publication-1",
      publicationAccessKey: "access-1",
      sourceProjectId: "source-project",
      releaseId: "release-1",
      agentId: "agent-1",
      requestedByUserId: "user-1",
    });
    assertEquals(Object.isFrozen(scope), true);
  });

  it("refuses a publication binding on a run without a requester", () => {
    assertDenied(() =>
      resolveManagedBrokerRunScope(ingress({ binding, requestedByUserId: null }), true)
    );
    assertDenied(() =>
      resolveManagedBrokerRunScope(
        ingress({
          sourceProjectId: "source-project",
          agentEntrypoint: "agents/support.ts",
          binding,
          requestedByUserId: null,
        }),
        true,
      )
    );
  });

  it("refuses a publication run when the deployment has not opted in", () => {
    assertDenied(() => resolveManagedBrokerRunScope(publication(), false));
  });

  it("refuses a publication-shaped run without a binding", () => {
    assertDenied(() =>
      resolveManagedBrokerRunScope(
        ingress({ sourceProjectId: "source-project", agentEntrypoint: "agents/support.ts" }),
        true,
      )
    );
  });

  it("refuses a binding on a run that is not publication-shaped", () => {
    assertDenied(() => resolveManagedBrokerRunScope(ingress({ binding }), true));
  });

  it("refuses a publication whose agent source is not a release", () => {
    assertDenied(() =>
      resolveManagedBrokerRunScope(
        ingress({
          sourceProjectId: "source-project",
          agentEntrypoint: "agents/support.ts",
          agentSource: { type: "branch" },
          binding,
        }),
        true,
      )
    );
  });

  for (
    const [field, value] of [
      ["releaseId", "release-2"],
      ["agentId", "agent-2"],
      ["requestedByUserId", "user-2"],
      ["executionProjectId", "other-home"],
      ["sourceProjectId", "other-source"],
    ] as const
  ) {
    it(`refuses a binding whose ${field} does not match the run`, () => {
      assertDenied(() => resolveManagedBrokerRunScope(publication({ [field]: value }), true));
    });
  }
});
