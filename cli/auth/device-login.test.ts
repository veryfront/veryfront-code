import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { requestDeviceLogin } from "./device-login.ts";

const api = "https://api.example.test";
const fixture = {
  device_code: "a".repeat(64),
  user_code: "ABCD-EFGH",
  verification_uri: api + "/auth/device",
  expires_in: 600,
  interval: 5,
};
describe("CLI device sign-in", () => {
  it("only shows the human code and sends the private credential to the trusted polling endpoint", async () => {
    const lines: string[] = [];
    const waits: number[] = [];
    let polls = 0;
    const token = await requestDeviceLogin(api, {
      transport: async (input, init) => {
        assertEquals(init?.method, "POST");
        assertEquals(init?.redirect, "error");
        if (input === fixture.verification_uri) return Response.json(fixture);
        assertEquals(input, api + "/auth/device/token");
        assertEquals(JSON.parse(String(init?.body)), { device_code: fixture.device_code });
        return Response.json(
          polls++ === 0
            ? { status: "pending" }
            : { status: "approved", access_token: "fixture-session" },
        );
      },
      show: (line) => lines.push(line),
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    assertEquals(token, "fixture-session");
    assertEquals(waits, [5000, 5000]);
    assertStringIncludes(lines.join(" "), fixture.user_code);
    assertStringIncludes(lines.join(" "), fixture.verification_uri);
    assertEquals(lines.join(" ").includes(fixture.device_code), false);
    assertEquals(lines.join(" ").includes(token), false);
  });
  for (const status of ["denied", "expired"]) {
    it(`stops immediately when ${status}`, async () => {
      await assertRejects(
        () =>
          requestDeviceLogin(api, {
            transport: async (input) =>
              Response.json(input === fixture.verification_uri ? fixture : { status }),
            show: () => {},
            wait: async () => {},
          }),
        Error,
        status,
      );
    });
  }
  it("rejects foreign verification pages before displaying anything", async () => {
    const lines: string[] = [];
    await assertRejects(
      () =>
        requestDeviceLogin(api, {
          transport: async () =>
            Response.json({
              ...fixture,
              verification_uri: "https://other.example.test/auth/device",
            }),
          show: (line) => lines.push(line),
        }),
      Error,
      "Invalid device",
    );
    assertEquals(lines, []);
  });
});
