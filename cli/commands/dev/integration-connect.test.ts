import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { createIntegrationClient } from "veryfront/integrations";
import { createLocalIntegrationConnect } from "./integration-connect.ts";

describe("local integration consent", () => {
  it("does not start consent in proxy mode or without a token and linked project", async () => {
    for (
      const [isProxyMode, auth] of [
        [true, { apiToken: "fixture-token", projectSlug: "fixture-project" }],
        [false, { projectSlug: "fixture-project" }],
        [false, { apiToken: "fixture-token" }],
      ] as const
    ) {
      const connect = createLocalIntegrationConnect({ isProxyMode }, () => auth, {
        createIntegrationClient: () => {
          throw new Error("must not create a client");
        },
        connectIntegration: () => {
          throw new Error("must not start consent");
        },
      });
      assertEquals(await connect("salesforce", "user", new AbortController().signal), false);
    }
  });

  it("uses current host auth and resumes only for an observed connection", async () => {
    const client = {} as Awaited<ReturnType<typeof createIntegrationClient>>;
    const signal = new AbortController().signal;
    let auth = {
      apiToken: "fixture-old-token",
      projectSlug: "old-project",
      apiBaseUrl: "https://api.veryfront.org",
    };
    const contexts: unknown[] = [];
    const calls: unknown[] = [];
    let result: unknown = { status: "setup_required" };
    const connect = createLocalIntegrationConnect({ isProxyMode: false }, () => auth, {
      createIntegrationClient: (context) => {
        contexts.push(context);
        return Promise.resolve(client);
      },
      connectIntegration: (actualClient, options, dependencies, actualSignal) => {
        assertEquals(actualClient, client);
        calls.push({ options, dependencies, signal: actualSignal });
        return Promise.resolve(result);
      },
    });
    auth = { ...auth, apiToken: "fixture-current-token", projectSlug: "current-project" };
    assertEquals(await connect("salesforce", "project", signal), false);
    assertEquals(contexts[0], {
      apiBaseUrl: "https://api.veryfront.org",
      authToken: "fixture-current-token",
      projectReference: "current-project",
      abortSignal: signal,
    });
    assertEquals(calls[0], {
      options: {
        subcommand: "connect",
        target: "salesforce",
        scope: "project",
        noBrowser: false,
        timeout: 300,
      },
      dependencies: {},
      signal,
    });
    for (const invalid of [null, "connection_observed", {}, { status: "awaiting_consent" }]) {
      result = invalid;
      assertEquals(await connect("salesforce", "user", signal), false);
    }
    result = { status: "connection_observed" };
    assertEquals(await connect("salesforce", "user", signal), true);
  });
});
