import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  atlassianBitbucketConfig,
  atlassianConfluenceConfig,
  atlassianJiraConfig,
} from "./atlassian.ts";

async function readConfluenceConnectorScopes(): Promise<string[]> {
  const connector = JSON.parse(
    await Deno.readTextFile("templates/integrations/confluence/connector.json"),
  ) as { auth: { scopes: string[] } };
  return connector.auth.scopes;
}

describe("Atlassian OAuth provider configs", () => {
  it("keeps Confluence runtime scopes aligned with the connector surface", async () => {
    assertEquals(atlassianConfluenceConfig.defaultScopes, await readConfluenceConnectorScopes());
  });

  it("uses Atlassian's JSON token protocol for Jira and Confluence", () => {
    assertEquals(atlassianJiraConfig.tokenRequestFormat, "json");
    assertEquals(atlassianConfluenceConfig.tokenRequestFormat, "json");
  });

  it("keeps each scaffold on its generated product callback", async () => {
    for (const config of [atlassianJiraConfig, atlassianConfluenceConfig]) {
      const connector = JSON.parse(
        await Deno.readTextFile(
          `templates/integrations/${config.serviceId}/connector.json`,
        ),
      ) as {
        auth: {
          callbackPath?: string;
          tokenAuthMethod?: string;
          additionalAuthParams?: Record<string, string>;
        };
      };
      assertEquals(
        connector.auth.callbackPath,
        `/api/auth/${config.serviceId}/callback`,
        `${config.serviceId} scaffold must use its generated product callback`,
      );
      assertEquals(
        connector.auth.tokenAuthMethod,
        "body",
        `${config.serviceId} scaffold must post its client credentials in the body`,
      );
      assertEquals(
        connector.auth.additionalAuthParams,
        config.additionalAuthParams,
        `${config.serviceId} scaffold must carry the runtime additional auth params`,
      );
    }
  });

  it("keeps every Atlassian runtime scope set aligned with its connector", async () => {
    for (
      const config of [atlassianJiraConfig, atlassianConfluenceConfig, atlassianBitbucketConfig]
    ) {
      const connector = JSON.parse(
        await Deno.readTextFile(
          `templates/integrations/${config.serviceId}/connector.json`,
        ),
      ) as { auth: { scopes: string[] } };
      assertEquals(config.defaultScopes, connector.auth.scopes);
    }
  });
});
