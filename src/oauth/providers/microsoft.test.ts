import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  microsoftOneDriveConfig,
  microsoftOutlookConfig,
  microsoftSharePointConfig,
  microsoftTeamsConfig,
} from "./microsoft.ts";

const integrations = new URL("../../../templates/integrations/", import.meta.url);

describe("Microsoft OAuth provider configs", () => {
  it("keeps every runtime scope set aligned with its connector", async () => {
    for (
      const config of [
        microsoftOutlookConfig,
        microsoftTeamsConfig,
        microsoftSharePointConfig,
        microsoftOneDriveConfig,
      ]
    ) {
      const connector = JSON.parse(
        await Deno.readTextFile(
          new URL(`${config.serviceId}/connector.json`, integrations),
        ),
      ) as { auth: { scopes: string[] } };
      assertEquals(config.defaultScopes, connector.auth.scopes);
    }
  });

  it("keeps the scaffolded Teams setup documentation aligned with its runtime scopes", async () => {
    const setup = await Deno.readTextFile(
      new URL("_base/files/SETUP.md", integrations),
    );
    const row = setup.split("\n").find((line) => line.startsWith("| Teams"));
    assertEquals(typeof row, "string");
    // offline_access is a protocol scope, not a permission anyone grants by hand.
    for (const scope of microsoftTeamsConfig.defaultScopes.filter((s) => s !== "offline_access")) {
      assertEquals(row?.includes(`\`${scope}\``), true, `SETUP.md omits ${scope}`);
    }
  });
});
