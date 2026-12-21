import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { projectId, userId } from "./broker-ingress.test-helpers.ts";
import { getHostedPersonActionCapability } from "./person-action-broker.ts";
import {
  fixture,
  publicationBinding,
  sourceId,
  terminal,
} from "../../../tests/fixtures/canonical-managed-broker.ts";

type Result = Awaited<ReturnType<typeof fixture>>;

/** A compact JWS standing in for the broker pod's projected service account token. */
const brokerCredential = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJicm9rZXItY3JlZGVudGlhbCJ9.c2lnbmVk";
const readBrokerCredential = () => Promise.resolve(brokerCredential);

/** A refused run never reads the API, claims admission or prepares an executor. */
function assertRefusedBeforeAdmission(result: Result, status = 403) {
  assertEquals(result.response.status, status);
  assertEquals(result.calls, []);
  assertEquals(result.prepared, 0);
  assertEquals(result.started, undefined);
}

describe("canonical managed broker account-agent publication runs", () => {
  for (const optedIn of [false, true]) {
    it(`keeps the project scope for a source project's own agent (opt-in: ${optedIn})`, async () => {
      const result = await fixture({ sameProject: true, publicationsOff: !optedIn });
      try {
        assertEquals(result.prepared, 1);
        assertEquals(result.runScope, { scopeKind: "project", projectId: sourceId });
        assert(result.calls.some(({ url }) => url.pathname.endsWith("/runtime/admission")));
      } finally {
        await result.close();
      }
    });
  }

  it("refuses a publication dispatch when the broker has not opted in", async () => {
    const result = await fixture({ publicationsOff: true });
    try {
      assertRefusedBeforeAdmission(result);
    } finally {
      await result.close();
    }
  });

  it("refuses a signed binding when the broker has not opted in", async () => {
    const bound = await fixture({ publicationsOff: true, binding: {} });
    try {
      assertRefusedBeforeAdmission(bound);
    } finally {
      await bound.close();
    }
  });

  it("refuses a publication dispatch without its signed binding", async () => {
    const result = await fixture({ binding: false });
    try {
      assertRefusedBeforeAdmission(result);
    } finally {
      await result.close();
    }
  });

  it("admits a bound publication run in the consuming execution home", async () => {
    const result = await fixture();
    try {
      assertEquals(result.prepared, 1);
      assertEquals(result.runScope, {
        scopeKind: "account-agent-publication",
        projectId,
        accountId: publicationBinding().accountId,
        publicationId: publicationBinding().publicationId,
        publicationAccessKey: publicationBinding().publicationAccessKey,
        sourceProjectId: sourceId,
        releaseId: "release-1",
        agentId: "builder",
        requestedByUserId: userId,
      });
      // Admission is claimed for the execution home, never the source project.
      const admission = result.calls.filter(({ url }) =>
        url.pathname.endsWith("/runtime/admission")
      );
      assertEquals(admission.length, 1);
      assertEquals(result.started?.installation.grant.execution.projectId, projectId);
      assertEquals(result.started?.installation.grant.execution.userId, userId);
    } finally {
      await result.close();
    }
  });

  for (
    const [name, overrides] of [
      ["release", { releaseId: "release-2" }],
      ["agent", { agentId: "other-agent" }],
      ["person", { requestedByUserId: "00000000-0000-4000-8000-000000000091" }],
      ["execution home", { executionProjectId: "00000000-0000-4000-8000-000000000092" }],
      ["source project", { sourceProjectId: "00000000-0000-4000-8000-000000000092" }],
    ] as const
  ) {
    it(`refuses a binding for another ${name} before admission`, async () => {
      const result = await fixture({ binding: overrides });
      try {
        assertRefusedBeforeAdmission(result);
      } finally {
        await result.close();
      }
    });
  }

  it("refuses a binding on a run whose agent comes from its own project", async () => {
    const result = await fixture({
      sameProject: true,
      forceBinding: true,
      binding: { executionProjectId: sourceId },
    });
    try {
      assertRefusedBeforeAdmission(result);
    } finally {
      await result.close();
    }
  });

  for (
    const malformed of [
      { version: 2 },
      { publicationAccessKey: "" },
      { publicationId: "not-a-uuid" },
      { unexpected: true },
    ]
  ) {
    it(`refuses a malformed binding ${JSON.stringify(malformed)}`, async () => {
      const result = await fixture({ binding: malformed });
      try {
        assertRefusedBeforeAdmission(result, 400);
      } finally {
        await result.close();
      }
    });
  }

  it("opens person actions only for a bound publication run with the broker credential", async () => {
    const cases = [
      ["bound publication", { readBrokerCredential, toolCallAdmissions: true }, true],
      ["project run", { readBrokerCredential, toolCallAdmissions: true, sameProject: true }, false],
      ["no broker credential", { toolCallAdmissions: true }, false],
      ["no tool-call admissions", { readBrokerCredential }, false],
    ] as const;
    for (const [name, options, opened] of cases) {
      const result = await fixture(options);
      try {
        assert(result.started, name);
        assertEquals(
          typeof getHostedPersonActionCapability(result.started.tools.admitToolCall),
          opened ? "function" : "undefined",
          name,
        );
      } finally {
        await result.close();
      }
    }
  });

  it("keeps the run, writer, terminal and binding authority out of executor data", async () => {
    const result = await fixture({ readBrokerCredential, toolCallAdmissions: true });
    try {
      assert(result.started);
      // Person actions are open for this run, and still nothing secret reaches the executor.
      assert(getHostedPersonActionCapability(result.started.tools.admitToolCall));
      const executorData = JSON.stringify({
        installation: result.started.installation,
        prepare: result.started.prepare,
        session: result.started.session,
        tools: result.started.tools,
      });
      for (
        const secret of [
          "api-auth-token",
          "run-event-token",
          "inference-token",
          "source-read-token",
          "broker-token",
          terminal,
          publicationBinding().publicationAccessKey,
          brokerCredential,
        ]
      ) {
        assertEquals(executorData.includes(secret), false, secret);
      }
      // Source reads stay with the host under the source credential only.
      assertEquals(result.started.trustedRuntime?.hostedKnowledgeAuthToken, "source-read-token");
      // Event appends go through the broker's opaque persistence handle.
      assertEquals(typeof result.started.persistence.publishParentRunEvents, "function");
    } finally {
      await result.close();
    }
  });
});
