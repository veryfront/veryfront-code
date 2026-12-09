import { register, tryResolve, unregister } from "../../extensions/contracts.ts";
import type { SchemaValidator } from "../../extensions/schema/index.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  agentServiceConfigSchema,
  parseAgentServiceConfig,
  parseHostedAgentServiceConfig,
  resolveAgentServiceInferenceApiBaseUrl,
} from "./config.ts";

describe("agent/agent-service-config", () => {
  let previousSchemaValidator: SchemaValidator | undefined;

  beforeEach(() => {
    previousSchemaValidator = tryResolve<SchemaValidator>("SchemaValidator");
    unregister("SchemaValidator");
  });

  afterEach(() => {
    unregister("SchemaValidator");
    if (previousSchemaValidator !== undefined) {
      register<SchemaValidator>("SchemaValidator", previousSchemaValidator);
    }
  });

  it("registers the built-in schema validator when used directly", () => {
    const config = parseAgentServiceConfig({});

    assertEquals(config.VERYFRONT_API_URL, "https://api.veryfront.com");
    assertEquals(config.VERYFRONT_PUBLIC_API_BASE_URL, undefined);
  });

  it("keeps inference routing inside the parsed service environment", () => {
    const isolated = parseAgentServiceConfig({
      VERYFRONT_API_URL: "http://isolated-control-plane.internal",
    });
    assertEquals(
      resolveAgentServiceInferenceApiBaseUrl(isolated),
      "http://isolated-control-plane.internal",
    );

    const publicRoute = parseAgentServiceConfig({
      VERYFRONT_API_URL: "http://isolated-control-plane.internal",
      VERYFRONT_PUBLIC_API_BASE_URL: "https://isolated-public-api.example",
    });
    assertEquals(
      resolveAgentServiceInferenceApiBaseUrl(publicRoute),
      "https://isolated-public-api.example",
    );
  });

  it("exposes agent service aliases without the hosted prefix", () => {
    const config = parseAgentServiceConfig({
      VERYFRONT_API_URL: "https://api.example.com",
    });

    assertEquals(config.VERYFRONT_MCP_URL, "https://api.example.com/mcp");
    assertEquals(agentServiceConfigSchema.parse({}).PORT, 3001);
  });

  it("derives the MCP URL without duplicating path separators", () => {
    const config = parseAgentServiceConfig({
      VERYFRONT_API_URL: "https://api.example.com/",
    });

    assertEquals(config.VERYFRONT_API_URL, "https://api.example.com/");
    assertEquals(config.VERYFRONT_MCP_URL, "https://api.example.com/mcp");
  });

  it("reads the registration client credentials, blank as unset", () => {
    const set = parseHostedAgentServiceConfig({
      VERYFRONT_AGENT_SERVICE_CLIENT_ID: "agent",
      VERYFRONT_AGENT_SERVICE_CLIENT_SECRET: "secret",
    });
    assertEquals(set.VERYFRONT_AGENT_SERVICE_CLIENT_ID, "agent");
    assertEquals(set.VERYFRONT_AGENT_SERVICE_CLIENT_SECRET, "secret");
    const blank = parseHostedAgentServiceConfig({ VERYFRONT_AGENT_SERVICE_CLIENT_ID: " " });
    assertEquals(blank.VERYFRONT_AGENT_SERVICE_CLIENT_ID, undefined);
  });

  it("builds agent service config defaults", () => {
    const config = parseHostedAgentServiceConfig({});

    assertEquals(config.VERYFRONT_API_URL, "https://api.veryfront.com");
    assertEquals(config.VERYFRONT_MCP_URL, "https://api.veryfront.com/mcp");
    assertEquals(config.VERYFRONT_STUDIO_MCP_URL, "");
    assertEquals(config.NODE_ENV, "development");
    assertEquals(config.VERYFRONT_ALLOW_UNVERIFIED_SERVICE_JWT, false);
    assertEquals(config.PORT, 3001);
    assertEquals(config.ALLOWED_ORIGINS, ["http://localhost:3000"]);
    assertEquals(config.OTEL_ENABLED, false);
    assertEquals(config.VERYFRONT_API_TOKEN, undefined);
    assertEquals(config.VERYFRONT_PROJECT_ID, undefined);
    assertEquals(config.VERYFRONT_AGENT_SERVICE_URL, undefined);
    assertEquals(config.VERYFRONT_AGENT_SERVICE_KEY, undefined);
    assertEquals(config.VERYFRONT_AGENT_SERVICE_REGISTRATION, "auto");
    assertEquals(config.VERYFRONT_AGENT_SERVICE_HEARTBEAT_INTERVAL_MS, 30000);
    assertEquals(config.VERYFRONT_AGENT_SERVICE_REGION, undefined);
    assertEquals(config.SERVICE_ACCOUNT_VERYFRONT_SERVER_ID, undefined);
    assertEquals(config.VERYFRONT_ENABLE_DURABLE_INVOKE_AGENT, false);
    assertEquals(config.VERYFRONT_ENABLE_DURABLE_TASK, false);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_ENABLED, true);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_TOKEN_BUDGET, 180000);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_RESERVE_TOKENS, 32000);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_RECENT_TAIL_TOKENS, 40000);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_MINIMUM_RECENT_TURNS, 2);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_MAX_SUMMARY_TOKENS, 8000);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_SUMMARY_INPUT_TOKENS, 64000);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_SUMMARY_MODEL, undefined);
    assertEquals(config.VERYFRONT_MODEL_STREAM_FIRST_PROGRESS_TIMEOUT_MS, undefined);
    assertEquals(config.VERYFRONT_MODEL_STREAM_SEMANTIC_IDLE_TIMEOUT_MS, undefined);
  });

  it("takes VERYFRONT_API_KEY as the token when VERYFRONT_API_TOKEN is unset, the token first, a token file blocking it", () => {
    assertEquals(
      parseHostedAgentServiceConfig({ VERYFRONT_API_KEY: "key-1" }).VERYFRONT_API_TOKEN,
      "key-1",
    );
    assertEquals(
      parseHostedAgentServiceConfig({ VERYFRONT_API_TOKEN: "token-1", VERYFRONT_API_KEY: "key-1" })
        .VERYFRONT_API_TOKEN,
      "token-1",
    );
    // A blank token, empty or whitespace-only, is unset, as the CLI and SDK read it: the key stands in.
    for (const blank of ["", "   "]) {
      assertEquals(
        parseHostedAgentServiceConfig({ VERYFRONT_API_TOKEN: blank, VERYFRONT_API_KEY: "key-1" })
          .VERYFRONT_API_TOKEN,
        "key-1",
      );
    }
    // Any token file selector, a blank one included, is the credential: the key never stands in for it.
    const withTokenFile = parseHostedAgentServiceConfig({
      VERYFRONT_API_TOKEN_FILE: "",
      VERYFRONT_API_KEY: "key-1",
    });
    assertEquals(withTokenFile.VERYFRONT_API_TOKEN, undefined);
    // Registration reads the selector to say why the key was not used.
    assertEquals(withTokenFile.VERYFRONT_API_TOKEN_FILE, "");
  });

  it("parses optional host-owned model stream budgets", () => {
    const config = parseAgentServiceConfig({
      VERYFRONT_MODEL_STREAM_FIRST_PROGRESS_TIMEOUT_MS: "90000",
      VERYFRONT_MODEL_STREAM_SEMANTIC_IDLE_TIMEOUT_MS: "20000",
    });
    assertEquals(config.VERYFRONT_MODEL_STREAM_FIRST_PROGRESS_TIMEOUT_MS, 90_000);
    assertEquals(config.VERYFRONT_MODEL_STREAM_SEMANTIC_IDLE_TIMEOUT_MS, 20_000);
  });

  it("rejects invalid host-owned model stream budgets", () => {
    for (const value of ["0", "-1", "1.5", "300001", "not-a-number"]) {
      assertThrows(() =>
        parseAgentServiceConfig({
          VERYFRONT_MODEL_STREAM_FIRST_PROGRESS_TIMEOUT_MS: value,
        })
      );
      assertThrows(() =>
        parseAgentServiceConfig({
          VERYFRONT_MODEL_STREAM_SEMANTIC_IDLE_TIMEOUT_MS: value,
        })
      );
    }
  });

  it("normalizes derived URLs, booleans, port, and origins", () => {
    const config = parseHostedAgentServiceConfig({
      VERYFRONT_API_URL: "https://api.example.com",
      VERYFRONT_PUBLIC_API_BASE_URL: "https://public-api.example.com",
      NODE_ENV: "production",
      PORT: "4200",
      OAUTH_PUBLIC_KEY: "public-key",
      VERYFRONT_ALLOW_UNVERIFIED_SERVICE_JWT: "true",
      VERYFRONT_STUDIO_MCP_URL: "https://studio.example.com/mcp",
      VERYFRONT_ENABLE_DURABLE_INVOKE_AGENT: "true",
      VERYFRONT_ENABLE_DURABLE_TASK: "true",
      ALLOWED_ORIGINS: "https://a.example.com, https://b.example.com",
      OTEL_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com",
      VERYFRONT_API_TOKEN: "token-1",
      VERYFRONT_PROJECT_ID: "11111111-1111-4111-a111-111111111111",
      VERYFRONT_AGENT_SERVICE_URL: "https://agent.example.com",
      VERYFRONT_AGENT_SERVICE_KEY: "agent-service-key",
      VERYFRONT_AGENT_SERVICE_REGISTRATION: "enabled",
      VERYFRONT_AGENT_SERVICE_HEARTBEAT_INTERVAL_MS: "45000",
      VERYFRONT_AGENT_SERVICE_REGION: "iad",
      SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: "00000000-0000-0000-0000-000000000001",
      POD_NAME: "veryfront-agent-7dd7b6f4d8-a1b2c",
      POD_UID: "11111111-1111-4111-a111-111111111111",
      POD_IP: "10.192.4.10",
      VERYFRONT_CONTEXT_COMPACTION_ENABLED: "false",
      VERYFRONT_CONTEXT_COMPACTION_TOKEN_BUDGET: "200000",
      VERYFRONT_CONTEXT_COMPACTION_RESERVE_TOKENS: "24000",
      VERYFRONT_CONTEXT_COMPACTION_RECENT_TAIL_TOKENS: "50000",
      VERYFRONT_CONTEXT_COMPACTION_MINIMUM_RECENT_TURNS: "3",
      VERYFRONT_CONTEXT_COMPACTION_MAX_SUMMARY_TOKENS: "12000",
      VERYFRONT_CONTEXT_COMPACTION_SUMMARY_INPUT_TOKENS: "70000",
      VERYFRONT_CONTEXT_COMPACTION_SUMMARY_MODEL: "openai/gpt-5.2-mini",
    });

    assertEquals(config.VERYFRONT_API_URL, "https://api.example.com");
    assertEquals(config.VERYFRONT_PUBLIC_API_BASE_URL, "https://public-api.example.com");
    assertEquals(config.VERYFRONT_MCP_URL, "https://api.example.com/mcp");
    assertEquals(config.NODE_ENV, "production");
    assertEquals(config.PORT, 4200);
    assertEquals(config.OAUTH_PUBLIC_KEY, "public-key");
    assertEquals(config.VERYFRONT_ALLOW_UNVERIFIED_SERVICE_JWT, true);
    assertEquals(config.VERYFRONT_STUDIO_MCP_URL, "https://studio.example.com/mcp");
    assertEquals(config.VERYFRONT_ENABLE_DURABLE_INVOKE_AGENT, true);
    assertEquals(config.VERYFRONT_ENABLE_DURABLE_TASK, true);
    assertEquals(config.ALLOWED_ORIGINS, ["https://a.example.com", "https://b.example.com"]);
    assertEquals(config.OTEL_ENABLED, true);
    assertEquals(config.OTEL_EXPORTER_OTLP_ENDPOINT, "https://otel.example.com");
    assertEquals(config.VERYFRONT_API_TOKEN, "token-1");
    assertEquals(config.VERYFRONT_PROJECT_ID, "11111111-1111-4111-a111-111111111111");
    assertEquals(config.VERYFRONT_AGENT_SERVICE_URL, "https://agent.example.com");
    assertEquals(config.VERYFRONT_AGENT_SERVICE_KEY, "agent-service-key");
    assertEquals(config.VERYFRONT_AGENT_SERVICE_REGISTRATION, "enabled");
    assertEquals(config.VERYFRONT_AGENT_SERVICE_HEARTBEAT_INTERVAL_MS, 45000);
    assertEquals(config.VERYFRONT_AGENT_SERVICE_REGION, "iad");
    assertEquals(
      config.SERVICE_ACCOUNT_VERYFRONT_SERVER_ID,
      "00000000-0000-0000-0000-000000000001",
    );
    assertEquals(config.POD_NAME, "veryfront-agent-7dd7b6f4d8-a1b2c");
    assertEquals(config.POD_UID, "11111111-1111-4111-a111-111111111111");
    assertEquals(config.POD_IP, "10.192.4.10");
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_ENABLED, false);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_TOKEN_BUDGET, 200000);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_RESERVE_TOKENS, 24000);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_RECENT_TAIL_TOKENS, 50000);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_MINIMUM_RECENT_TURNS, 3);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_MAX_SUMMARY_TOKENS, 12000);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_SUMMARY_INPUT_TOKENS, 70000);
    assertEquals(config.VERYFRONT_CONTEXT_COMPACTION_SUMMARY_MODEL, "openai/gpt-5.2-mini");
  });

  it("maps legacy boolean registration aliases onto the canonical modes", () => {
    assertEquals(
      parseHostedAgentServiceConfig({ VERYFRONT_AGENT_SERVICE_REGISTRATION: "true" })
        .VERYFRONT_AGENT_SERVICE_REGISTRATION,
      "enabled",
      "legacy REGISTRATION=true must normalize to enabled",
    );
    assertEquals(
      parseHostedAgentServiceConfig({ VERYFRONT_AGENT_SERVICE_REGISTRATION: "false" })
        .VERYFRONT_AGENT_SERVICE_REGISTRATION,
      "disabled",
      "legacy REGISTRATION=false must normalize to disabled",
    );
  });

  it("rejects invalid API URLs", () => {
    assertThrows(() => parseHostedAgentServiceConfig({ VERYFRONT_API_URL: "not-a-url" }));
    assertThrows(() =>
      parseHostedAgentServiceConfig({ VERYFRONT_PUBLIC_API_BASE_URL: "not-a-url" })
    );
  });
});
