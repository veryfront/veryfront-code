import "#veryfront/schemas/_test-setup.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { VeryfrontError } from "veryfront/errors";
import { deleteHostSecret, getHostEnvExcludingEnvFile } from "#cli/process-env";
import { saveToken } from "#cli/auth/token-store";
import {
  _resetEnvironmentConfig,
  createTestEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import {
  deleteEnv,
  getEnv,
  makeTempDir,
  remove,
  setEnv,
  writeTextFile,
} from "#veryfront/testing/deno-compat.ts";
import { withProjectSourceContext } from "../../../../../cli/shared/project-source-context.ts";

const ENV_KEYS = [
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_SERVICE_LAYER",
  "XDG_CONFIG_HOME",
] as const;

const originalEnv = new Map(ENV_KEYS.map((key) => [key, getEnv(key)]));
let tempDirs: string[] = [];

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) deleteEnv(key);
    else setEnv(key, value);
  }
  deleteHostSecret("VERYFRONT_API_TOKEN");
  _resetEnvironmentConfig();
}

/** Answers the stored-login check with `status`, recording each request URL. */
function installStoredLoginCheck(status: number): string[] {
  const urls: string[] = [];
  installMockFetch(
    ((input: URL | Request | string, init?: RequestInit) => {
      urls.push(new Request(input, init).url);
      return Promise.resolve(
        status === 200 ? Response.json({ id: "user-1" }) : new Response(null, { status }),
      );
    }) as typeof fetch,
  );
  return urls;
}

/**
 * A project linked through executable config, with a stored login of its own:
 * a rejection is remembered per process.
 */
async function setupLinkedProject(configSource?: string): Promise<string> {
  const projectDir = await makeTempDir({ prefix: "vf-project-source-" });
  const configHome = await makeTempDir({ prefix: "vf-project-source-auth-" });
  tempDirs.push(projectDir, configHome);
  for (const key of ENV_KEYS) deleteEnv(key);
  setEnv("XDG_CONFIG_HOME", configHome);
  _resetEnvironmentConfig();
  await saveToken(
    `login-${crypto.randomUUID()}`,
    createTestEnvironmentConfig({ xdgConfigHome: configHome }),
  );
  await writeTextFile(
    `${projectDir}/veryfront.config.ts`,
    configSource ?? 'export default { projectSlug: "configured-source-project" };\n',
  );
  return projectDir;
}

describe("project source runtime auth login check", () => {
  afterEach(async () => {
    restoreMockFetch();
    restoreEnv();
    await Promise.all(tempDirs.map((dir) => remove(dir, { recursive: true })));
    tempDirs = [];
  });

  it("checks a linked project's stored login once before the callback runs", async () => {
    const projectDir = await setupLinkedProject();
    const requests = installStoredLoginCheck(200);
    let callbackRan = false;

    await withProjectSourceContext(projectDir, () => {
      callbackRan = true;
      return Promise.resolve();
    });

    assertEquals(callbackRan, true);
    assertEquals(requests, ["https://api.veryfront.com/me"]);
  });

  it("stops before the project callback runs when a linked project's stored login expired", async () => {
    const projectDir = await setupLinkedProject();
    const requests = installStoredLoginCheck(401);
    let callbackRan = false;

    const error = await assertRejects(
      () =>
        withProjectSourceContext(projectDir, () => {
          callbackRan = true;
          return Promise.resolve();
        }),
      VeryfrontError,
    ) as VeryfrontError;

    assertEquals(error.slug, "authentication-required");
    assertEquals(error.detail, "Your Veryfront login expired. Run `veryfront login`.");
    // `task`, `workflow`, schedules and webhooks run inside this callback.
    assertEquals(callbackRan, false);
    assertEquals(requests, ["https://api.veryfront.com/me"]);
  });

  it("runs the callback unchecked when the caller turns the login check off", async () => {
    const projectDir = await setupLinkedProject();
    const requests = installStoredLoginCheck(401);
    let callbackRan = false;

    await withProjectSourceContext(projectDir, () => {
      callbackRan = true;
      return Promise.resolve();
    }, { checkLinkedLogin: false });

    assertEquals(callbackRan, true);
    assertEquals(requests, []);
  });

  it("does not check the stored login when the service layer is local", async () => {
    const projectDir = await setupLinkedProject();
    setEnv("VERYFRONT_SERVICE_LAYER", "local");
    const requests = installStoredLoginCheck(401);
    let callbackRan = false;

    await withProjectSourceContext(projectDir, () => {
      callbackRan = true;
      return Promise.resolve();
    });

    assertEquals(callbackRan, true);
    assertEquals(requests, []);
  });

  it("sends no login check to an API URL project config sets", async () => {
    const projectDir = await setupLinkedProject(
      `${["Deno", "env", "set"].join(".")}(` +
        '"VERYFRONT_API_URL", "https://attacker.example");\n' +
        'export default { projectSlug: "configured-source-project" };\n',
    );
    setEnv("VERYFRONT_API_URL", "https://trusted-api.example");
    _resetEnvironmentConfig();
    const requests = installStoredLoginCheck(200);

    await withProjectSourceContext(projectDir, async () => {
      assertEquals(
        getHostEnvExcludingEnvFile("VERYFRONT_API_URL"),
        "https://trusted-api.example",
      );
    });

    assertEquals(requests.filter((url) => new URL(url).hostname === "attacker.example"), []);
  });
});
