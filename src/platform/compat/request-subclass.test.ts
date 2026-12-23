import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { withGlobalRequest } from "./http/native-request-use.test-helpers.ts";

it("retains request pathname diagnostics behind a subclassed global Request", async () => {
  await withGlobalRequest(class extends Request {}, async () => {
    const { extractRequestPathname } = await import("../../errors/request-instance.ts?subclass");
    assertEquals(extractRequestPathname(new Request("https://example.test/guard")), "/guard");
  });
});

it("retains size and content-type guards behind a subclassed global Request", async () => {
  await withGlobalRequest(class extends Request {}, async () => {
    const { validateRequestLimits } = await import(
      "../../security/input-validation/limits.ts?subclass"
    );
    validateRequestLimits(new Request("https://example.test/"));
    assertThrows(
      () =>
        validateRequestLimits(new Request("https://example.test/" + "x".repeat(200)), {
          maxUrlLength: 100,
        }),
      Error,
      "URL too long",
    );
  });
});

it("retains cookie authentication behind a subclassed global Request", async () => {
  await withGlobalRequest(class extends Request {}, async () => {
    const { getHostedServiceTokenFromRequest } = await import(
      "../../agent/service/auth.ts?subclass"
    );
    assertEquals(
      getHostedServiceTokenFromRequest(
        new Request("https://example.test/", { headers: { cookie: "authToken=fixture" } }),
      ),
      "fixture",
    );
  });
});

it("keeps missing-accessor diagnostics and authentication conservative", async () => {
  const request = new Request("https://example.test/guard");
  let reads = 0;
  Object.defineProperty(request, "headers", {
    get() {
      reads++;
      throw new Error("untrusted headers");
    },
  });
  await withGlobalRequest(class {}, async () => {
    const { extractRequestPathname } = await import("../../errors/request-instance.ts?missing");
    const { getHostedServiceTokenFromRequest } = await import(
      "../../agent/service/auth.ts?missing"
    );
    assertEquals(extractRequestPathname(request), undefined);
    assertEquals(getHostedServiceTokenFromRequest(request), null);
    assertEquals(reads, 0);
  });
});

it("refuses validation without captured accessors before reading replaceable members", async () => {
  const request = new Request("https://example.test/guard");
  let reads = 0;
  Object.defineProperty(request, "url", {
    get() {
      reads++;
      return "https://example.test/";
    },
  });
  await withGlobalRequest(class {}, async () => {
    const { validateRequestLimits } = await import(
      "../../security/input-validation/limits.ts?missing"
    );
    assertThrows(() => validateRequestLimits(request), TypeError, "accessor url is unavailable");
    assertEquals(reads, 0);
  });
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
