import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createCanonicalCapabilitiesHandler } from "./canonical-capabilities.ts";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
const projectId = "11111111-1111-4111-8111-111111111111";
const reference = {
  version: 1 as const,
  projectId,
  environmentId: "22222222-2222-4222-8222-222222222222",
  releaseId: "33333333-3333-4333-8333-333333333333",
  deploymentId: "44444444-4444-4444-8444-444444444444",
  configurationId: `configuration-${"a".repeat(64)}`,
};
const path = "/api/control-plane/runtime/capabilities";
async function fixture(kind: "task" | "workflow" = "task") {
  const raw = JSON.stringify({
    requestId: "cap-run",
    projectId,
    surface: "studio",
    projectRunConfiguration: { kind, reference },
  });
  const signature = await createControlPlaneSignature(raw, {
    projectId,
    requestId: "cap-run",
    requestPath: path,
  });
  const request = () =>
    new Request(`https://project.test${path}`, {
      method: "POST",
      body: raw,
      headers: { "x-veryfront-control-plane-jws": signature.jws },
    });
  return {
    request,
    options: {
      publicKeyPem: signature.publicKeyPem,
      audience: "demo-project",
      projectId,
      expectedSurface: "studio" as const,
      signal: new AbortController().signal,
    },
  };
}
describe("read-only captured run capability", () => {
  it("reports run-only capability without claiming any agent service", async () => {
    const f = await fixture();
    const response = await createCanonicalCapabilitiesHandler({
      ...f.options,
      accountAgentExecution: false,
      confirmProjectRunExecution: (_kind, ref) => ref,
    }).handle(f.request());
    assertEquals(response.status, 200);
    const document = await response.json();
    assertEquals(Object.keys(document.capabilities), ["project_run_execution"]);
  });

  for (const kind of ["task", "workflow"] as const) {
    it(`acknowledges only the registered ${kind} source reference`, async () => {
      const f = await fixture(kind);
      let calls = 0;
      const handler = createCanonicalCapabilitiesHandler({
        ...f.options,
        confirmProjectRunExecution(received, selected) {
          calls++;
          assertEquals(received, kind);
          assertEquals(selected, reference);
          return selected;
        },
      });
      const response = await handler.handle(f.request());
      assertEquals(response.status, 200);
      assertEquals(response.headers.get("cache-control"), "no-store");
      assertEquals((await response.json()).capabilities.project_run_execution, {
        version: 1,
        kind,
        admission_protocol: 2,
        single_use: true,
        reference,
      });
      assertEquals(calls, 1);
    });
  }
  it("does not infer captured run support from the agent protocol", async () => {
    const f = await fixture();
    assertEquals(
      (await createCanonicalCapabilitiesHandler(f.options).handle(f.request())).status,
      503,
    );
  });
  it("refuses missing or substituted registry references", async () => {
    for (const mismatch of [true, false]) {
      const f = await fixture();
      const response = await createCanonicalCapabilitiesHandler({
        ...f.options,
        confirmProjectRunExecution() {
          if (mismatch) throw new Error("not installed");
          return { ...reference, deploymentId: projectId };
        },
      }).handle(f.request());
      assertEquals(response.status, 503);
    }
  });
  it("verifies signature before reading the deployment registry", async () => {
    const f = await fixture();
    let calls = 0;
    const request = f.request();
    request.headers.set("x-veryfront-control-plane-jws", "forged");
    assertEquals(
      (await createCanonicalCapabilitiesHandler({
        ...f.options,
        confirmProjectRunExecution() {
          calls++;
          return reference;
        },
      }).handle(request)).status,
      401,
    );
    assertEquals(calls, 0);
  });
});
