import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { resolveSandboxAuthToken } from "./config.ts";

function fakeJwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${encode({ alg: "RS256" })}.${encode(claims)}.signature`;
}

Deno.test("resolveSandboxAuthToken refuses a sandbox command credential", () => {
  const token = fakeJwt({ tokenUse: "sandbox_execution", sandboxId: "sandbox-1" });
  assertThrows(
    () => resolveSandboxAuthToken({ authToken: token }),
    Error,
    "A sandbox command credential cannot create or control sandboxes.",
  );
});

Deno.test("resolveSandboxAuthToken keeps other credentials", () => {
  const runtimeToken = fakeJwt({ tokenUse: "project_scoped_service_account" });
  assertEquals(resolveSandboxAuthToken({ authToken: runtimeToken }), runtimeToken);
  assertEquals(resolveSandboxAuthToken({ authToken: "vf_api_key" }), "vf_api_key");
});
