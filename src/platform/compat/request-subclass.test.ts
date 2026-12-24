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
  await withGlobalRequest(function MissingRequest() {}, async () => {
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
  await withGlobalRequest(function MissingRequest() {}, async () => {
    const { validateRequestLimits } = await import(
      "../../security/input-validation/limits.ts?missing"
    );
    assertThrows(() => validateRequestLimits(request), TypeError, "accessor url is unavailable");
    assertEquals(reads, 0);
  });
});
