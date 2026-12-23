import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { SUPPORTED_INTEGRATION_NAMES } from "./feature-flags.ts";
import { loadIntegrationConfig } from "../../templates/integration-loader.ts";

function getConnector(name: string) {
  const connector = connectors.find((item) => item.name === name);
  assertExists(connector, `Expected connector ${name} to exist`);
  return connector;
}

describe("connector setup and side-effect metadata", () => {
  it("declares requiresWrite on every endpoint-backed tool", () => {
    const undeclared = connectors.flatMap((connector) =>
      connector.tools
        .filter((tool) => tool.endpoint && typeof tool.requiresWrite !== "boolean")
        .map((tool) => tool.id)
    );

    assertEquals(undeclared, []);
  });

  it("publishes the declared payment effects without losing them in generation", () => {
    const expected: Record<string, string[]> = {
      adyen: ["create_payment_session", "create_payment_link", "capture_payment", "create_refund"],
      deel: ["review_timesheet"],
      gocardless: ["create_payment", "create_subscription", "retry_payment"],
      klarna: ["capture_order", "refund_order", "cancel_order", "release_remaining_authorization"],
      mollie: ["create_payment", "create_payment_link", "create_refund"],
      unzer: [
        "create_charge",
        "refund_charge",
        "authorize_payment",
        "charge_authorization",
        "cancel_authorization",
      ],
      paddle: ["create_price"],
      sendcloud: ["create_shipment"],
    };
    for (const [name, ids] of Object.entries(expected)) {
      for (const id of ids) {
        const tool = getConnector(name).tools.find((item) => item.id === `${name}__${id}`);
        assertExists(tool, `${name}__${id}`);
        assertEquals(tool.requiresWrite, true);
        assertEquals(
          tool.kind,
          ["paddle", "sendcloud"].includes(name) ? "payment_adjacent" : "payment",
        );
      }
    }
  });

  it("requires only environment variables that auth or an endpoint reads", () => {
    // Descriptions may mention a variable without the executor reading it.
    const withoutProse = (value: unknown) =>
      JSON.stringify(value, (key, item) => key === "description" ? undefined : item);
    const unread = connectors.flatMap((connector) => {
      const read = withoutProse(connector.auth) +
        withoutProse(connector.tools.map((tool) => tool.endpoint ?? null));
      return (connector.envVars ?? [])
        .filter((envVar) => envVar.required && envVar.default === undefined)
        .filter((envVar) => !/_CLIENT_(ID|SECRET)$/.test(envVar.name))
        .filter((envVar) => !read.includes(envVar.name))
        .map((envVar) => `${connector.name}:${envVar.name}`);
    });

    assertEquals(unread, []);
  });

  it("gives every default connector a category", () => {
    const uncategorized = SUPPORTED_INTEGRATION_NAMES.filter((name) =>
      !getConnector(name).category
    );

    assertEquals(uncategorized, []);
  });

  it("publishes a setup guide for every default connector", () => {
    const withoutGuide = SUPPORTED_INTEGRATION_NAMES.filter((name) =>
      !getConnector(name).setupGuide
    );

    assertEquals(withoutGuide, []);
  });

  it("publishes a setup guide for the connectors the catalog once left without one", () => {
    // These four shipped in the catalog with no setupGuide at all, so the docs and the Studio
    // readiness surfaces had nothing to show for them (veryfront-issue-inbox#4452).
    const gaps: string[] = [];
    for (const name of ["persona", "sap", "servicenow", "zendesk"]) {
      const guide = getConnector(name).setupGuide;
      if (!guide) {
        gaps.push(`${name}: no setup guide`);
        continue;
      }
      // Every variable the connector requires has to be named by the steps a reader follows.
      const text = JSON.stringify(guide.steps);
      for (const envVar of getConnector(name).envVars ?? []) {
        if (envVar.required && !text.includes(envVar.name)) gaps.push(`${name}: ${envVar.name}`);
      }
      // The guide ends on a read-only check, as Gmail's and Salesforce's do.
      const last = guide.steps.at(-1);
      if (last?.title !== "Verify access") gaps.push(`${name}: last step is ${last?.title}`);
      const readOnly = getConnector(name).tools.find((tool) =>
        tool.endpoint && !tool.requiresWrite
      );
      if (readOnly?.name && !(last?.description ?? "").includes(readOnly.name)) {
        gaps.push(`${name}: check does not name ${readOnly.name}`);
      }
    }

    assertEquals(gaps, []);
  });

  it("requires a Zendesk OAuth access token and an explicit subdomain", () => {
    const guide = getConnector("zendesk").setupGuide;
    assertExists(guide);
    const firstStep = guide.steps[0];
    assertExists(firstStep);
    assertStringIncludes(firstStep.description, "authorization code");
    assertStringIncludes(firstStep.description, "OAuth access token");
    assert(!firstStep.description.includes("or API token"));
    assertStringIncludes(guide.steps.at(-1)?.description ?? "", "subdomain");
    assert(!JSON.stringify(guide).includes("tools need no argument"));
  });

  it("gives every default OAuth guide its callbacks, client variables, scopes and a read-only check", async () => {
    const gaps: string[] = [];
    for (const name of SUPPORTED_INTEGRATION_NAMES) {
      const connector = getConnector(name);
      const guide = connector.setupGuide;
      if (!guide || connector.auth.type !== "oauth2") continue;
      // The generated catalog drops callbackPath, so read it from connector.json.
      const localCallback = (await loadIntegrationConfig(name))?.auth.callbackPath;
      if (!localCallback) {
        gaps.push(`${name}: connector.json declares no callbackPath`);
        continue;
      }
      const text = JSON.stringify(guide);
      const expected = [
        `https://api.veryfront.com/oauth/callback/${name}`,
        localCallback,
        ...(connector.envVars ?? [])
          .map((envVar) => envVar.name)
          .filter((envVar) => /_CLIENT_(ID|SECRET)$/.test(envVar)),
      ];
      const missing = expected.filter((value) => !text.includes(value));
      // Google scope URLs may be named by their last segment, e.g. gmail.readonly.
      for (const scope of connector.auth.scopes ?? []) {
        const shortName = scope.split("/").filter(Boolean).at(-1) ?? scope;
        if (!text.includes(scope) && !text.includes(shortName)) missing.push(scope);
      }

      const check = guide.steps.at(-1);
      const readTools = connector.tools
        .filter((tool) => tool.requiresWrite === false)
        .map((tool) => tool.name);
      if (
        check?.title !== "Verify access" ||
        !readTools.some((tool) => check.description.includes(tool))
      ) {
        missing.push("a final Verify access step that names a read-only tool");
      }
      gaps.push(...missing.map((value) => `${name}: ${value}`));
    }

    assertEquals(gaps, []);
  });

  it("requests only harvest:all and targets only Harvest endpoints", () => {
    const harvest = getConnector("harvest");
    assertEquals(harvest.auth.scopes, ["harvest:all"]);

    for (const tool of harvest.tools) {
      if (!tool.endpoint) continue;
      const { hostname, pathname } = new URL(tool.endpoint.url);
      assert(
        (hostname === "api.harvestapp.com" || hostname === "id.getharvest.com") &&
          !pathname.split("/").includes("forecast"),
        `Check the requested Harvest scopes for ${tool.id}`,
      );
    }
  });

  it("documents Gmail's OAuth app ownership, consent restrictions and a read-only check", () => {
    const guide = getConnector("gmail").setupGuide;
    assertExists(guide);
    const text = JSON.stringify(guide);

    assertStringIncludes(text, "GOOGLE_CLIENT_ID");
    assertStringIncludes(text, "https://api.veryfront.com/oauth/callback/gmail");
    assertStringIncludes(text, "/api/auth/gmail/callback");
    assertStringIncludes(text, "Testing");
    assertStringIncludes(text, "gmail.modify");
    assertEquals(guide.steps.at(-1)?.title, "Verify access");
    assertStringIncludes(guide.steps.at(-1)?.description ?? "", "List Emails");
  });

  it("names the Salesforce service-account variables in the published guide", () => {
    const notes = getConnector("salesforce").setupGuide?.notes?.join("\n") ?? "";

    for (
      const name of [
        "SALESFORCE_SERVICE_ACCOUNT_CLIENT_ID",
        "SALESFORCE_SERVICE_ACCOUNT_CLIENT_SECRET",
        "SALESFORCE_SERVICE_ACCOUNT_LOGIN_URL",
      ]
    ) {
      assertStringIncludes(notes, name);
    }
    assertStringIncludes(notes, "https://veryfront.com/docs/integrations/salesforce");
  });

  it("opens the Salesforce guide with the admin install and keeps the service account out of the steps", () => {
    const guide = getConnector("salesforce").setupGuide;
    assertExists(guide);

    // One action per step: the admin installs the package before anyone can connect, and the
    // service-account mode is documented beside the steps instead of sitting inside them.
    assertEquals(guide.steps.map((step) => step.title), [
      "Install the Veryfront package",
      "Enable the Veryfront app",
      "Connect your own Salesforce",
      "Verify access",
    ]);
    assertStringIncludes(guide.steps[0]?.description ?? "", "Install for Admins Only");
    assertEquals(
      guide.steps.filter((step) => /service account/i.test(`${step.title} ${step.description}`))
        .map((step) => step.title),
      [],
    );
  });

  it("cites the current Salesforce page, not the retired Set up Salesforce guide", async () => {
    // The old /docs/code page redirects, so neither the published guide nor the service-account
    // variables may keep citing it or its #use-a-service-account anchor.
    for (
      const value of [
        JSON.stringify(getConnector("salesforce")),
        JSON.stringify(await loadIntegrationConfig("salesforce")),
      ]
    ) {
      assert(!value.includes("/docs/code/guides/integrations/salesforce"));
    }
    for (
      const name of [
        "SALESFORCE_SERVICE_ACCOUNT_CLIENT_ID",
        "SALESFORCE_SERVICE_ACCOUNT_CLIENT_SECRET",
        "SALESFORCE_SERVICE_ACCOUNT_LOGIN_URL",
      ]
    ) {
      const envVar = (await loadIntegrationConfig("salesforce"))?.envVars?.find((entry) =>
        entry.name === name
      );
      assertEquals(envVar?.docsUrl, "https://veryfront.com/docs/integrations/salesforce");
    }
  });

  it("matches the Salesforce setup metadata to the published Salesforce guide", () => {
    const salesforce = getConnector("salesforce");
    const required = Object.fromEntries(
      (salesforce.envVars ?? []).map((envVar) => [envVar.name, envVar.required]),
    );
    // Hosted OAuth uses the installed Veryfront package; the service-account
    // variables are required together only when a run uses that mode.
    assertEquals(required, {
      SALESFORCE_CLIENT_ID: false,
      SALESFORCE_CLIENT_SECRET: false,
      SALESFORCE_SERVICE_ACCOUNT_CLIENT_ID: false,
      SALESFORCE_SERVICE_ACCOUNT_CLIENT_SECRET: false,
      SALESFORCE_SERVICE_ACCOUNT_LOGIN_URL: false,
    });

    const guide = salesforce.setupGuide;
    assertExists(guide);
    const text = JSON.stringify(guide);
    assertStringIncludes(text, "installPackage.apexp?p0=04tfj000000RX37AAG");
    assertStringIncludes(text, "External Client App Manager");
    assertStringIncludes(text, "https://api.veryfront.com/oauth/callback/salesforce");
    assertStringIncludes(text, "My Domain");
    assert(!text.includes("Connected App Setup"));
    assertEquals(guide.steps.at(-1)?.title, "Verify access");
    assertStringIncludes(guide.steps.at(-1)?.description ?? "", "Find Customer");
  });

  it("does not require the Twilio sender number for the read tools", () => {
    const twilio = getConnector("twilio");
    const phoneNumber = twilio.envVars?.find((envVar) => envVar.name === "TWILIO_PHONE_NUMBER");

    assertEquals(phoneNumber?.required, false);
    assert(
      twilio.tools
        .filter((tool) => tool.endpoint)
        .every((tool) => !JSON.stringify(tool.endpoint).includes("TWILIO_PHONE_NUMBER")),
    );
  });

  it("pins the Neo4j read query to the Query API read access mode", () => {
    const neo4j = getConnector("neo4j");
    const readTool = neo4j.tools.find((tool) => tool.id === "neo4j__run_cypher_query");
    const writeTool = neo4j.tools.find((tool) => tool.id === "neo4j__run_cypher_write");

    assertEquals(readTool?.requiresWrite, false);
    assertEquals(readTool?.endpoint?.body?.accessMode?.default, "Read");
    assertEquals(readTool?.endpoint?.body?.accessMode?.fixed, true);
    assertEquals(writeTool?.requiresWrite, true);
    assertEquals(writeTool?.endpoint?.body?.accessMode, undefined);
    assert(!JSON.stringify(neo4j).includes("does not enforce read-only access"));
  });
});
