import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";

it("preserves guarded Request fetches when the host omits keepalive", async () => {
  const prototype = Request.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "keepalive");
  Reflect.deleteProperty(prototype, "keepalive");
  try {
    const { guardedEgressFetch } = await import(
      "../../../src/security/sandbox/worker-egress-guard.ts?without-keepalive"
    );
    const request = new Request("https://example.test/", { method: "POST", body: "fixture" });
    const response = await guardedEgressFetch(request, undefined, {
      options: { resolveHost: () => Promise.resolve(["93.184.216.34"]) },
      fetchImpl: (_input, init) => {
        assertEquals(init?.keepalive, undefined);
        assertEquals(init?.method, "POST");
        return Promise.resolve(new Response("ok"));
      },
    });
    assertEquals(await response.text(), "ok");
  } finally {
    if (descriptor) Object.defineProperty(prototype, "keepalive", descriptor);
  }
});

it("refuses a present Request option without a captured getter", async () => {
  const prototype = Request.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "keepalive");
  Object.defineProperty(prototype, "keepalive", { configurable: true, value: false });
  try {
    const { guardedEgressFetch } = await import(
      "../../../src/security/sandbox/worker-egress-guard.ts?uncapturable-keepalive"
    );
    await assertRejects(
      () => guardedEgressFetch(new Request("https://example.test/")),
      TypeError,
      "Request accessor is unavailable",
    );
  } finally {
    if (descriptor) Object.defineProperty(prototype, "keepalive", descriptor);
    else Reflect.deleteProperty(prototype, "keepalive");
  }
});

// Replay each guard's existing behavioral contract in a fresh realm. Installing
// the subclass before the normal test preload also covers modules imported by
// that preload, such as outbound-fetch and native-brand-checks.
const guardSuites = [
  "src/security/input-validation/limits.test.ts",
  "src/security/sandbox/worker-egress-guard.test.ts",
  "src/security/sandbox/worker-script.test.ts",
  "src/security/http/outbound-fetch.test.ts",
  "src/agent/service/routes.test.ts",
  "src/agent/service/definition.test.ts",
  "src/agent/hosted/ag-ui-chat-request.test.ts",
  "src/provider/veryfront-cloud/shared.test.ts",
  "src/platform/compat/native-brand-checks.test.ts",
];

for (const suite of guardSuites) {
  it(`preserves ${suite} decisions with a subclassed global Request`, async () => {
    const { buildTestFileCommandArgs, TEST_FILE_ENV } = await import(
      "../../../scripts/test/run-test-file.ts"
    );
    const args = buildTestFileCommandArgs([suite]);
    const preload = args.indexOf("--preload=src/testing/preload.ts");
    assertEquals(preload >= 0, true);
    args[preload] = "--preload=src/platform/compat/request-subclass.test-preload.ts";
    const result = await new Deno.Command(Deno.execPath(), {
      args,
      env: { ...TEST_FILE_ENV, DENO_JOBS: "1" },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const decoder = new TextDecoder();
    assertEquals(result.code, 0, decoder.decode(result.stdout) + decoder.decode(result.stderr));
  });
}
