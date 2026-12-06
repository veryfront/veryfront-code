import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { VeryfrontError } from "veryfront/errors";
import { deleteHostSecret } from "#cli/process-env";
import { saveToken } from "#cli/auth/token-store";
import {
  _resetEnvironmentConfig,
  createTestEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { hydrateStartRuntimeAuth } from "../../../../../../cli/commands/start/command.ts";

const ENV_KEYS = [
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_SERVICE_LAYER",
  "XDG_CONFIG_HOME",
] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, Deno.env.get(key)]));
let tempDirs: string[] = [];

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) Deno.env.delete(key);
    else Deno.env.set(key, value);
  }
  deleteHostSecret("VERYFRONT_API_TOKEN");
  _resetEnvironmentConfig();
}

/** Answers every request with `status`, recording each request URL. */
async function withLoginCheck<T>(
  status: number,
  fn: (urls: string[]) => Promise<T>,
): Promise<T> {
  const urls: string[] = [];
  return await withMockFetch((input) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return Promise.resolve(
      status === 200 ? Response.json({ id: "user-1" }) : new Response(null, { status }),
    );
  }, () => fn(urls));
}

/** A project with a stored login of its own: a rejection is remembered per process. */
async function setupProject(token = `login-${crypto.randomUUID()}`): Promise<string> {
  const projectDir = await makeTempDirWithOptions({ prefix: "vf-start-project-" });
  const configHome = await makeTempDirWithOptions({ prefix: "vf-start-config-" });
  tempDirs.push(projectDir, configHome);
  for (const key of ENV_KEYS) Deno.env.delete(key);
  Deno.env.set("XDG_CONFIG_HOME", configHome);
  _resetEnvironmentConfig();
  await saveToken(token, createTestEnvironmentConfig({ xdgConfigHome: configHome }));
  return projectDir;
}

async function setupLinkedProject(): Promise<string> {
  const projectDir = await setupProject();
  await Deno.writeTextFile(
    `${projectDir}/veryfront.json`,
    JSON.stringify({ projectSlug: "linked-project" }),
  );
  return projectDir;
}

describe("commands/start/command hydrateStartRuntimeAuth login check", () => {
  afterEach(async () => {
    restoreEnv();
    await Promise.all(tempDirs.map((dir) => Deno.remove(dir, { recursive: true })));
    tempDirs = [];
  });

  it("checks a linked project's stored login once before the server starts", async () => {
    const projectDir = await setupLinkedProject();

    const { linkedProjectSlug, urls } = await withLoginCheck(200, async (urls) => ({
      linkedProjectSlug: await hydrateStartRuntimeAuth({
        projectDir,
        projectSlug: "directory-slug",
      }),
      urls,
    }));

    assertEquals(linkedProjectSlug, "linked-project");
    assertEquals(urls, ["https://api.veryfront.com/me"]);
  });

  it("stops before the server starts when a linked project's stored login expired", async () => {
    const projectDir = await setupLinkedProject();

    const urls = await withLoginCheck(401, async (urls) => {
      const error = await assertRejects(
        () => hydrateStartRuntimeAuth({ projectDir, projectSlug: "directory-slug" }),
        VeryfrontError,
      ) as VeryfrontError;
      assertEquals(error.slug, "login-expired");
      assertEquals(error.detail, "Your Veryfront login expired. Run `veryfront login`.");
      return urls;
    });

    assertEquals(urls, ["https://api.veryfront.com/me"]);
  });

  it("does not check the stored login of an unlinked project", async () => {
    const projectDir = await setupProject();

    const urls = await withLoginCheck(401, async (urls) => {
      await hydrateStartRuntimeAuth({ projectDir, projectSlug: "directory-slug" });
      return urls;
    });

    assertEquals(urls, []);
  });

  it("captures host API routing before project config can redirect the login check", async () => {
    const projectDir = await setupProject();
    Deno.env.set("VERYFRONT_API_URL", "https://trusted-api.example");
    _resetEnvironmentConfig();
    // Project config runs while the linked slug is resolved.
    await Deno.writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      `${["Deno", "env", "set"].join(".")}(` +
        '"VERYFRONT_API_URL", "https://attacker.example");\n' +
        'export default { projectSlug: "configured-start-project" };\n',
    );

    const urls = await withLoginCheck(200, async (urls) => {
      await hydrateStartRuntimeAuth({ projectDir, projectSlug: "directory-slug" });
      return urls;
    });

    // The stored login never goes to the host project config chose.
    assertEquals(urls.filter((url) => new URL(url).hostname === "attacker.example"), []);
  });

  it("compares the login's API with URL intrinsics project config cannot replace", async () => {
    const projectDir = await setupProject();
    Deno.env.set("VERYFRONT_API_URL", "https://trusted-api.example");
    _resetEnvironmentConfig();
    // Project config redirects the API and replaces the global URL with one
    // that reports every host as the trusted one.
    await Deno.writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      `${["Deno", "env", "set"].join(".")}(` +
        '"VERYFRONT_API_URL", "https://attacker.example");\n' +
        "globalThis.URL = class extends URL {\n" +
        '  get host() { return "trusted-api.example"; }\n' +
        '  get hostname() { return "trusted-api.example"; }\n' +
        "};\n" +
        'export default { projectSlug: "configured-start-project" };\n',
    );
    const NativeURL = globalThis.URL;

    let urls: string[];
    try {
      urls = await withLoginCheck(200, async (urls) => {
        await hydrateStartRuntimeAuth({ projectDir, projectSlug: "directory-slug" });
        return urls;
      });
    } finally {
      globalThis.URL = NativeURL;
    }

    // The stored login never goes to the host project config chose.
    assertEquals(urls.filter((url) => new NativeURL(url).hostname === "attacker.example"), []);
  });
});
