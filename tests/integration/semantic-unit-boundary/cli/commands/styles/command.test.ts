import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { VeryfrontError } from "veryfront/errors";
import { deleteHostSecret } from "#cli/process-env";
import { saveToken } from "#cli/auth/token-store";
import {
  _resetEnvironmentConfig,
  createTestEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { stylesCommand } from "../../../../../../cli/commands/styles/command.ts";

const ENV_KEYS = [
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_PROJECT_ID",
  "VERYFRONT_SERVICE_LAYER",
  "XDG_CONFIG_HOME",
] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, Deno.env.get(key)]));
let tempDirs: string[] = [];

describe("styles build-artifact linked-login check", () => {
  afterEach(async () => {
    restoreMockFetch();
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

  it("stops before reading the project when the stored login expired", async () => {
    const configHome = await makeTempDirWithOptions({ prefix: "vf-styles-login-config-" });
    tempDirs.push(configHome);
    for (const key of ENV_KEYS) Deno.env.delete(key);
    Deno.env.set("XDG_CONFIG_HOME", configHome);
    Deno.env.set("VERYFRONT_PROJECT_SLUG", "linked-styles-project");
    _resetEnvironmentConfig();
    // A rejection is remembered per process, so this case stores its own login.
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

    const error = await assertRejects(
      () =>
        stylesCommand({
          subcommand: "build-artifact",
          config: JSON.stringify({ branch: "main" }),
          debug: false,
        }),
      VeryfrontError,
    ) as VeryfrontError;

    assertEquals(error.slug, "login-expired");
    // Only the login check: no project source or style artifact request.
    assertEquals(requests, ["https://api.veryfront.com/me"]);
  });
});
