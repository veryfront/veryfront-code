import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { __resetOperatorVeryfrontApiOriginsForTests } from "#veryfront/security/http/outbound-fetch.ts";
import {
  _resetEnvironmentConfig,
  createTestEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { deleteHostSecret } from "#cli/process-env";
import { saveToken } from "#cli/auth/token-store";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { setQuietMode } from "../../../../../../cli/utils/index.ts";
import { handleScheduleCommand } from "../../../../../../cli/commands/schedule/handler.ts";
import { handleSchedulesCommand } from "../../../../../../cli/commands/schedules/handler.ts";
import { handleWebhookCommand } from "../../../../../../cli/commands/webhook/handler.ts";
import { handleWebhooksCommand } from "../../../../../../cli/commands/webhooks/handler.ts";

const ENV_KEYS = [
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_SERVICE_LAYER",
  "XDG_CONFIG_HOME",
] as const;

const LISTINGS: ReadonlyArray<readonly [string, (projectDir: string) => Promise<void>]> = [
  [
    "schedule list",
    (dir) => handleScheduleCommand({ _: ["schedule", "list"], "project-dir": dir }),
  ],
  ["schedule", (dir) => handleScheduleCommand({ _: ["schedule"], "project-dir": dir })],
  ["schedules", (dir) => handleSchedulesCommand({ _: ["schedules"] }, dir)],
  ["webhook list", (dir) => handleWebhookCommand({ _: ["webhook", "list"], "project-dir": dir })],
  ["webhook", (dir) => handleWebhookCommand({ _: ["webhook"], "project-dir": dir })],
  ["webhooks", (dir) => handleWebhooksCommand({ _: ["webhooks"] }, dir)],
];

describe("schedule and webhook listings skip the linked-login check", () => {
  const previous = new Map<string, string | undefined>();
  let tempDirs: string[] = [];

  beforeEach(() => {
    for (const key of ENV_KEYS) previous.set(key, Deno.env.get(key));
    setQuietMode(true);
  });

  afterEach(async () => {
    restoreMockFetch();
    setQuietMode(false);
    __resetOperatorVeryfrontApiOriginsForTests();
    await stopEsbuild();
    for (const key of ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
    deleteHostSecret("VERYFRONT_API_TOKEN");
    _resetEnvironmentConfig();
    await Promise.all(tempDirs.map((dir) => Deno.remove(dir, { recursive: true })));
    tempDirs = [];
  });

  for (const [command, list] of LISTINGS) {
    it(`\`veryfront ${command}\` lists a linked project with an expired stored login`, async () => {
      const projectDir = await makeTempDirWithOptions({ prefix: "vf-list-login-project-" });
      const configHome = await makeTempDirWithOptions({ prefix: "vf-list-login-config-" });
      tempDirs.push(projectDir, configHome);
      for (const key of ENV_KEYS) Deno.env.delete(key);
      Deno.env.set("XDG_CONFIG_HOME", configHome);
      Deno.env.set("VERYFRONT_PROJECT_SLUG", "linked-project");
      _resetEnvironmentConfig();
      // A rejection is remembered per process, so each case stores its own login.
      await saveToken(
        `expired-${crypto.randomUUID()}`,
        createTestEnvironmentConfig({ xdgConfigHome: configHome }),
      );
      const requests: string[] = [];
      installMockFetch(
        ((input: URL | Request | string, init?: RequestInit) => {
          requests.push(new Request(input, init).url);
          return Promise.resolve(new Response(null, { status: 401 }));
        }) as typeof fetch,
      );

      await list(projectDir);

      // Listing reads local definitions only: the login is not sent anywhere.
      assertEquals(requests, []);
    });
  }
});
