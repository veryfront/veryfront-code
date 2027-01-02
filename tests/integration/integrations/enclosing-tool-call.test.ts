import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { withRegisteredToolCall } from "#veryfront/tool/registered-mcp-server.ts";
import { nameEnclosingToolCall } from "#veryfront/integrations/integration-transport.ts";

const call = {
  tool_call_id: "call-1",
  occurrence_id: "11111111-1111-4111-8111-111111111111",
};

function names(url: string): boolean {
  const value = withRegisteredToolCall(
    "send_report",
    call,
    () => nameEnclosingToolCall(new URL(url)),
  );
  if (value === undefined) return false;
  assertEquals(JSON.parse(decodeURIComponent(value)), { tool_name: "send_report", ...call });
  return true;
}

describe("nameEnclosingToolCall", () => {
  it("names the call only on the run route of the configured API", async () => {
    await withEnv({
      VERYFRONT_API_URL: "https://internal.example.com",
      VERYFRONT_API_BASE_URL: "https://api.example.com/gateway/v2/",
    }, () => {
      const run = "integration-tools/github__create_issue/run";
      const expected: [url: string, named: boolean][] = [
        [`https://api.example.com/gateway/v2/${run}`, true],
        [`https://api.example.com/${run}?dry=1`, true],
        [`https://api.example.com/api/${run}`, true],
        [`https://internal.example.com/${run}`, true],
        [`https://api.example.com/other/${run}`, false],
        [`https://api.example.com/gateway/v2/other/${run}`, false],
        [`https://other.example.com/${run}`, false],
        [`http://api.example.com/${run}`, false],
        ["https://api.example.com/integration-tools", false],
        ["https://api.example.com/integration-tools/%E0%A4%A/run", false],
        // The approved call itself is not made inside another one.
        ["https://api.example.com/integration-tools/send_report/run", false],
      ];
      assertEquals(expected.map(([url]) => [url, names(url)]), expected);
      return Promise.resolve();
    });
  });

  it("names no call when the configured API address is invalid", async () => {
    await withEnv({ VERYFRONT_API_BASE_URL: "api.example.com" }, () => {
      assertEquals(
        names("https://api.example.com/integration-tools/github__create_issue/run"),
        false,
      );
      return Promise.resolve();
    });
  });
});
