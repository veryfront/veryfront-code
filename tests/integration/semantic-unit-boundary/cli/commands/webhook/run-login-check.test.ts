import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { clearProjectAgentRuntimeRegistries } from "#veryfront/agent/project/agent-runtime.ts";
import { clearTranspileCache } from "#veryfront/discovery/transpiler.ts";
import { __resetOperatorVeryfrontApiOriginsForTests } from "#veryfront/security/http/outbound-fetch.ts";
import {
  _resetEnvironmentConfig,
  createTestEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { VeryfrontError } from "veryfront/errors";
import { deleteHostSecret } from "#cli/process-env";
import { saveToken } from "#cli/auth/token-store";
import { setJsonMode } from "../../../../../../cli/shared/json-output.ts";
import type { ParsedArgs } from "../../../../../../cli/shared/types.ts";
import { handleWebhookCommand } from "../../../../../../cli/commands/webhook/handler.ts";

const ENV_KEYS = [
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_SERVICE_LAYER",
  "XDG_CONFIG_HOME",
] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, Deno.env.get(key)]));
const originalExit = Deno.exit;
const originalConsoleLog = console.log;
let tempDirs: string[] = [];

class ExitSentinel extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

/** A linked project whose webhook runs only for `opened` events, with an expired login. */
async function setupProject(): Promise<{ projectDir: string; requests: string[] }> {
  const projectDir = await makeTempDirWithOptions({ prefix: "vf-webhook-login-project-" });
  const configHome = await makeTempDirWithOptions({ prefix: "vf-webhook-login-config-" });
  tempDirs.push(projectDir, configHome);
  for (const key of ENV_KEYS) Deno.env.delete(key);
  Deno.env.set("XDG_CONFIG_HOME", configHome);
  Deno.env.set("VERYFRONT_PROJECT_SLUG", "linked-webhook-project");
  _resetEnvironmentConfig();
  // A rejection is remembered per process, so each case stores its own login.
  await saveToken(
    `expired-${crypto.randomUUID()}`,
    createTestEnvironmentConfig({ xdgConfigHome: configHome }),
  );
  await Deno.mkdir(`${projectDir}/webhooks`, { recursive: true });
  await Deno.writeTextFile(`${projectDir}/veryfront.config.ts`, "export default {};\n");
  await Deno.writeTextFile(
    `${projectDir}/webhooks/pull-request.ts`,
    [
      'import { webhook } from "veryfront/webhook";',
      "export default webhook({",
      '  id: "pull-request",',
      '  target: { kind: "task", id: "target-must-not-run" },',
      "  eventFilter: {",
      '    mode: "all",',
      '    conditions: [{ path: "action", operator: "equals", value: "opened" }],',
      "  },",
      "});",
      "",
    ].join("\n"),
  );
  await Deno.writeTextFile(`${projectDir}/closed.json`, JSON.stringify({ action: "closed" }));
  await Deno.writeTextFile(`${projectDir}/opened.json`, JSON.stringify({ action: "opened" }));

  const requests: string[] = [];
  installMockFetch(
    ((input: URL | Request | string, init?: RequestInit) => {
      requests.push(new Request(input, init).url);
      return Promise.resolve(new Response(null, { status: 401 }));
    }) as typeof fetch,
  );
  return { projectDir, requests };
}

async function runWebhook(projectDir: string, payloadFile: string): Promise<number | undefined> {
  setJsonMode(true);
  console.log = () => {};
  // deno-lint-ignore no-explicit-any
  (Deno as any).exit = (code = 0) => {
    throw new ExitSentinel(code);
  };
  try {
    await handleWebhookCommand(
      {
        _: ["webhook", "run", "pull-request"],
        payload: `${projectDir}/${payloadFile}`,
        "project-dir": projectDir,
        json: true,
      } as ParsedArgs,
    );
    return undefined;
  } catch (error) {
    if (!(error instanceof ExitSentinel)) throw error;
    return error.code;
  }
}

describe("webhook run linked-login check", () => {
  afterEach(async () => {
    // deno-lint-ignore no-explicit-any
    (Deno as any).exit = originalExit;
    console.log = originalConsoleLog;
    setJsonMode(false);
    restoreMockFetch();
    clearProjectAgentRuntimeRegistries();
    clearTranspileCache();
    __resetOperatorVeryfrontApiOriginsForTests();
    for (const key of ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
    deleteHostSecret("VERYFRONT_API_TOKEN");
    _resetEnvironmentConfig();
    await Promise.all(tempDirs.map((dir) => Deno.remove(dir, { recursive: true })));
    tempDirs = [];
  });

  afterAll(async () => {
    await stopEsbuild();
  });

  it("ignores a payload the filter does not match without checking the login", async () => {
    const { projectDir, requests } = await setupProject();

    const exitCode = await runWebhook(projectDir, "closed.json");

    assertEquals(exitCode, 0);
    assertEquals(requests, []);
  });

  it("stops a matching payload before its target runs when the login expired", async () => {
    const { projectDir, requests } = await setupProject();

    const error = await assertRejects(
      () => runWebhook(projectDir, "opened.json"),
      VeryfrontError,
    ) as VeryfrontError;

    assertEquals(error.slug, "login-expired");
    assertEquals(requests, ["https://api.veryfront.com/me"]);
  });
});
