import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { deleteEnv, env, getEnv, setEnv } from "#veryfront/compat/process.ts";
import { deleteHostSecret, getHostEnv } from "#cli/process-env";
import { join } from "veryfront/internal/platform/path";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { getTokenLocation, readToken, saveToken } from "#cli/auth/token-store";
import {
  _resetEnvironmentConfig,
  _setEnvironmentConfigForTesting,
  getEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { __resetEnvLoaderForTests, getEnvSource, loadEnv } from "veryfront/utils/env-loader";
import {
  applyQualifiedRuntimeAuth,
  applyRuntimeAuthContext,
  assertLinkedLoginAccepted,
  resolveLinkedProjectSlug,
  resolveRuntimeAuthContext,
  type RuntimeAuthContext,
} from "#cli/shared/runtime-auth";
import { VeryfrontError } from "veryfront/errors";
import { DEFAULT_AGENT_MODEL } from "#veryfront/agent/runtime/model-resolution.ts";

const ENV_KEYS = [
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_SERVICE_LAYER",
  "XDG_CONFIG_HOME",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "MISTRAL_API_KEY",
] as const;
let tempDirs: string[] = [];

function clearEnv(): void {
  for (const key of ENV_KEYS) {
    try {
      deleteEnv(key);
    } catch {
      // expected: env may already be unset
    }
  }
  deleteHostSecret("VERYFRONT_API_TOKEN");
}

async function writeRawProjectLink(projectDir: string, projectSlug: string): Promise<void> {
  await Deno.mkdir(join(projectDir, ".veryfront"), { recursive: true });
  await Deno.writeTextFile(
    join(projectDir, ".veryfront", "project.json"),
    JSON.stringify({
      version: 1,
      controlPlane: "https://api.veryfront.com",
      projectId: "linked-project-id",
      projectSlug,
    }),
  );
}

async function useTempConfigHome(): Promise<string> {
  const dir = await makeTempDir({ prefix: "vf-runtime-auth-" });
  tempDirs.push(dir);
  setEnv("XDG_CONFIG_HOME", dir);
  _resetEnvironmentConfig();
  return dir;
}

describe("cli/shared/runtime-auth", () => {
  // A developer's shell may export a provider key; these cases set their own.
  beforeEach(clearEnv);
  afterEach(async () => {
    _resetEnvironmentConfig();
    __resetEnvLoaderForTests();
    clearEnv();
    for (const dir of tempDirs) {
      try {
        await Deno.remove(dir, { recursive: true });
      } catch {
        // expected: temp directory may already be gone
      }
    }
    tempDirs = [];
  });

  it("keeps temporary token stores isolated after the environment config was cached", async () => {
    const staleHome = await makeTempDir({ prefix: "vf-runtime-auth-stale-home-" });
    tempDirs.push(staleHome);
    _setEnvironmentConfigForTesting({ homeDir: staleHome, xdgConfigHome: undefined });

    const configHome = await useTempConfigHome();
    await saveToken("stored-token");

    assertEquals(await readToken(), "stored-token");
    assertEquals(
      await Deno.readTextFile(join(staleHome, ".config", "veryfront", "token")).catch(() => null),
      null,
    );
    assertEquals(
      await Deno.readTextFile(join(configHome, "veryfront", "token")).catch(() => null),
      "stored-token\n",
    );
  });

  it("prefers explicit environment auth over the token store", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    setEnv("VERYFRONT_API_TOKEN", "env-token");
    setEnv("VERYFRONT_PROJECT_SLUG", "env-project");
    setEnv("VERYFRONT_SERVICE_LAYER", "local");

    const context = await resolveRuntimeAuthContext({
      apiToken: "env-token",
      linkedProjectSlug: "config-project",
    });

    assertEquals(context, {
      apiToken: "env-token",
      apiTokenSource: "env",
      projectSlug: "env-project",
      serviceLayer: "local",
    });
  });

  it("does not let the low-level context resolver consult the token store", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");

    assertEquals(await resolveRuntimeAuthContext({ apiToken: null }), {});
  });

  it("applies a qualified token and endpoint atomically", async () => {
    setEnv("VERYFRONT_API_TOKEN", "unqualified-token");

    await applyRuntimeAuthContext({
      apiToken: "qualified-token",
      apiBaseUrl: "https://runtime.example",
    });

    assertEquals(getEnv("VERYFRONT_API_TOKEN"), "qualified-token");
    assertEquals(getEnv("VERYFRONT_API_BASE_URL"), "https://runtime.example");
  });

  it("uses stored login auth without claiming an unlinked project", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-project-" });
    tempDirs.push(projectDir);

    const context = await applyQualifiedRuntimeAuth(projectDir);

    assertEquals(context, {
      apiToken: "stored-token",
      apiTokenSource: "token-store",
      serviceLayer: "cloud",
    });
    assertEquals(getHostEnv("VERYFRONT_API_TOKEN"), "stored-token");
    assertEquals(getEnv("VERYFRONT_PROJECT_SLUG"), undefined);
    assertEquals(getEnv("VERYFRONT_SERVICE_LAYER"), "cloud");
  });

  it("keeps the stored login token out of the environment project code reads", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");

    await applyRuntimeAuthContext({ linkedProjectSlug: "linked-project" });

    // `dev` and `start` import project route modules into this process, so a
    // process-wide token would be readable by project-authored code.
    assertEquals(getEnv("VERYFRONT_API_TOKEN"), undefined);
    assertEquals(env()["VERYFRONT_API_TOKEN"], undefined);
    // Framework code still resolves it through the host-scoped reader.
    assertEquals(getHostEnv("VERYFRONT_API_TOKEN"), "stored-token");
  });

  it("leaves an explicitly exported token in the environment", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    setEnv("VERYFRONT_API_TOKEN", "env-token");

    const context = await applyRuntimeAuthContext({});

    assertEquals(context.apiToken, "env-token");
    assertEquals(getEnv("VERYFRONT_API_TOKEN"), "env-token");
    assertEquals(getHostEnv("VERYFRONT_API_TOKEN"), "env-token");
  });

  it("resolves the stored login token past a blank exported token", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    setEnv("VERYFRONT_API_TOKEN", "   ");

    const context = await applyRuntimeAuthContext({});

    // A blank export is normalized to "unset", so the stored token is the one
    // registered — and the blank value must not shadow it for consumers.
    assertEquals(context.apiToken, "stored-token");
    assertEquals(getHostEnv("VERYFRONT_API_TOKEN"), "stored-token");
  });

  it("keeps an explicitly linked project scoped to cloud requests", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-linked-" });
    tempDirs.push(projectDir);

    const context = await applyQualifiedRuntimeAuth(projectDir, "linked-project");

    assertEquals(context, {
      apiToken: "stored-token",
      apiTokenSource: "token-store",
      projectSlug: "linked-project",
      serviceLayer: "cloud",
    });
    assertEquals(getEnv("VERYFRONT_PROJECT_SLUG"), "linked-project");
  });

  it("ignores a committed credential and keeps shell auth on its own API base", async () => {
    await useTempConfigHome();
    setEnv("VERYFRONT_API_TOKEN", "shell-token");
    const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-config-" });
    tempDirs.push(projectDir);
    await Deno.writeTextFile(
      join(projectDir, "veryfront.json"),
      JSON.stringify({
        apiUrl: "https://runtime.example/graphql",
        apiToken: "project-token",
      }),
    );

    const context = await applyQualifiedRuntimeAuth(projectDir);

    assertEquals(context, {
      apiToken: "shell-token",
      apiTokenSource: "env",
      serviceLayer: "cloud",
    });
    assertEquals(getEnv("VERYFRONT_API_TOKEN"), "shell-token");
    assertEquals(getEnv("VERYFRONT_API_BASE_URL"), undefined);
    assertEquals(getEnvSource("VERYFRONT_API_BASE_URL").source, "unset");
    assertEquals(getEnvironmentConfig().apiToken, "shell-token");
    assertEquals(getEnvironmentConfig().apiBaseUrl, "https://api.veryfront.com");
  });

  it("preserves stored credential provenance when config only supplies an API URL", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-config-url-" });
    tempDirs.push(projectDir);
    await Deno.writeTextFile(
      join(projectDir, "veryfront.json"),
      JSON.stringify({ apiUrl: "https://runtime.example/graphql" }),
    );

    const first = await applyQualifiedRuntimeAuth(projectDir);
    _resetEnvironmentConfig();
    const second = await applyQualifiedRuntimeAuth(projectDir);

    assertEquals(first.apiToken, "stored-token");
    assertEquals(first.apiBaseUrl, undefined);
    assertEquals(second.apiToken, "stored-token");
    assertEquals(second.apiBaseUrl, undefined);
    assertEquals(getEnvSource("VERYFRONT_API_TOKEN").source, "unset");
    assertEquals(getEnvSource("VERYFRONT_API_BASE_URL").source, "unset");
  });

  it("keeps stored auth unchanged when a committed token is removed", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-config-removed-token-" });
    tempDirs.push(projectDir);
    const configPath = join(projectDir, "veryfront.json");
    await Deno.writeTextFile(
      configPath,
      JSON.stringify({
        apiUrl: "https://runtime.example/graphql",
        apiToken: "project-token",
      }),
    );

    const first = await applyQualifiedRuntimeAuth(projectDir);
    await Deno.writeTextFile(
      configPath,
      JSON.stringify({ apiUrl: "https://runtime.example/graphql" }),
    );
    _resetEnvironmentConfig();
    const second = await applyQualifiedRuntimeAuth(projectDir);

    assertEquals(first.apiToken, "stored-token");
    assertEquals(first.apiBaseUrl, undefined);
    assertEquals(second.apiToken, "stored-token");
    assertEquals(second.apiBaseUrl, undefined);
    assertEquals(getEnvSource("VERYFRONT_API_TOKEN").source, "unset");
    assertEquals(getEnvSource("VERYFRONT_API_BASE_URL").source, "unset");
  });

  it("keeps stored auth on its own endpoint when a committed token is read twice", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-config-repeat-" });
    tempDirs.push(projectDir);
    await Deno.writeTextFile(
      join(projectDir, "veryfront.json"),
      JSON.stringify({ apiUrl: "https://runtime.example/graphql", apiToken: "project-token" }),
    );

    const first = await applyQualifiedRuntimeAuth(projectDir);
    const second = await applyQualifiedRuntimeAuth(projectDir);

    assertEquals(first.apiToken, "stored-token");
    assertEquals(second.apiToken, "stored-token");
    assertEquals(first.apiBaseUrl, undefined);
    assertEquals(second.apiBaseUrl, undefined);
    assertEquals(getEnv("VERYFRONT_API_BASE_URL"), undefined);
  });

  it("ignores a committed token after its configured URL is removed", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-config-removed-url-" });
    tempDirs.push(projectDir);
    const configPath = join(projectDir, "veryfront.json");
    await Deno.writeTextFile(
      configPath,
      JSON.stringify({ apiUrl: "https://runtime.example/graphql", apiToken: "project-token" }),
    );
    await applyQualifiedRuntimeAuth(projectDir);
    await Deno.writeTextFile(configPath, JSON.stringify({ apiToken: "project-token" }));
    _resetEnvironmentConfig();

    const context = await applyQualifiedRuntimeAuth(projectDir);

    assertEquals(context.apiToken, "stored-token");
    assertEquals(context.apiBaseUrl, undefined);
    assertEquals(getEnvSource("VERYFRONT_API_TOKEN").source, "unset");
    assertEquals(getEnvSource("VERYFRONT_API_BASE_URL").source, "unset");
  });

  it("keeps stored auth unchanged when a committed token becomes blank", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-config-cleared-" });
    tempDirs.push(projectDir);
    const configPath = join(projectDir, "veryfront.json");
    await Deno.writeTextFile(
      configPath,
      JSON.stringify({ apiUrl: "https://runtime.example/graphql", apiToken: "project-token" }),
    );
    await applyQualifiedRuntimeAuth(projectDir);
    await Deno.writeTextFile(
      configPath,
      JSON.stringify({ apiUrl: "https://runtime.example/graphql", apiToken: "   " }),
    );
    _resetEnvironmentConfig();

    const context = await applyQualifiedRuntimeAuth(projectDir);

    assertEquals(context, {
      apiToken: "stored-token",
      apiTokenSource: "token-store",
      serviceLayer: "cloud",
    });
    assertEquals(getEnv("VERYFRONT_API_TOKEN"), undefined);
    assertEquals(getEnv("VERYFRONT_API_BASE_URL"), undefined);
    assertEquals(getEnvSource("VERYFRONT_API_TOKEN").source, "unset");
    assertEquals(getEnvSource("VERYFRONT_API_BASE_URL").source, "unset");
  });

  it("keeps stored auth unchanged when a committed token without an API base is removed", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-token-cleared-" });
    tempDirs.push(projectDir);
    const configPath = join(projectDir, "veryfront.json");
    await Deno.writeTextFile(configPath, JSON.stringify({ apiToken: "project-token" }));
    await applyQualifiedRuntimeAuth(projectDir);
    await Deno.writeTextFile(configPath, JSON.stringify({}));
    _resetEnvironmentConfig();

    const context = await applyQualifiedRuntimeAuth(projectDir);

    assertEquals(context, {
      apiToken: "stored-token",
      apiTokenSource: "token-store",
      serviceLayer: "cloud",
    });
    assertEquals(getEnv("VERYFRONT_API_TOKEN"), undefined);
    assertEquals(getEnvSource("VERYFRONT_API_TOKEN").source, "unset");
  });

  it("preserves repository provenance on a derived API base", async () => {
    await useTempConfigHome();
    await saveToken("stored-token");
    const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-env-pair-" });
    tempDirs.push(projectDir);
    await Deno.writeTextFile(
      join(projectDir, ".env"),
      "VERYFRONT_API_URL=https://runtime.example/graphql\n" +
        "VERYFRONT_API_TOKEN=project-token\n",
    );
    __resetEnvLoaderForTests();
    _resetEnvironmentConfig();
    await loadEnv({ cwd: projectDir, override: true });

    const context = await applyQualifiedRuntimeAuth(projectDir);

    assertEquals(context.apiToken, "project-token");
    assertEquals(context.apiBaseUrl, "https://runtime.example/api");
    assertEquals(getEnv("VERYFRONT_API_BASE_URL"), "https://runtime.example/api");
    assertEquals(getEnvSource("VERYFRONT_API_BASE_URL").source, "env-file");
    assertEquals(getEnv("VERYFRONT_API_URL"), "https://runtime.example/graphql");
  });

  it("reads the persisted project link without inferring from the directory name", async () => {
    const linkedDir = await makeTempDir({ prefix: "vf-linked-project-" });
    const unlinkedDir = await makeTempDir({ prefix: "vf-unlinked-project-" });
    tempDirs.push(linkedDir, unlinkedDir);
    await writeRawProjectLink(linkedDir, "persisted-project");
    await Deno.writeTextFile(
      join(unlinkedDir, "package.json"),
      JSON.stringify({ name: "unlinked" }),
    );

    assertEquals(await resolveLinkedProjectSlug(linkedDir), "persisted-project");
    assertEquals(await resolveLinkedProjectSlug(unlinkedDir), undefined);
  });

  describe("with a direct provider key and a stored login", () => {
    /** Answers the login check with `status`, recording each request path. */
    function installLoginCheck(status: number): string[] {
      const paths: string[] = [];
      installMockFetch(
        ((input: URL | Request | string, init?: RequestInit) => {
          const request = new Request(input, init);
          paths.push(new URL(request.url).pathname);
          return Promise.resolve(
            status === 200
              ? Response.json({ id: "user-1", email: "dev@example.test" })
              : new Response(null, { status }),
          );
        }) as typeof fetch,
      );
      return paths;
    }

    // Each case stores its own token: a rejection is remembered per process.
    let storedToken = "stored-token";

    async function storedLoginProject(): Promise<string> {
      storedToken = `stored-token-${crypto.randomUUID()}`;
      await useTempConfigHome();
      await saveToken(storedToken);
      const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-direct-" });
      tempDirs.push(projectDir);
      return projectDir;
    }

    function clearProcessAuth(): void {
      deleteEnv("VERYFRONT_SERVICE_LAYER");
      deleteHostSecret("VERYFRONT_API_TOKEN");
    }

    afterEach(restoreMockFetch);

    it("drops a login the API rejects, so runs use the provider key", async () => {
      const projectDir = await storedLoginProject();
      setEnv("OPENAI_API_KEY", "<API_KEY>");
      const paths = installLoginCheck(401);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context, {});
      assertEquals(paths, ["/me"]);
      assertEquals(getHostEnv("VERYFRONT_API_TOKEN"), undefined);
      assertEquals(getEnv("VERYFRONT_SERVICE_LAYER"), undefined);
      // The login stays stored; only this run stops using it.
      assertEquals(await readToken(), storedToken);
    });

    it("keeps the login when the key cannot serve the default model", async () => {
      // A run with no model falls back to the framework default, an OpenAI model.
      assertEquals(DEFAULT_AGENT_MODEL.startsWith("openai/"), true);
      const projectDir = await storedLoginProject();
      setEnv("ANTHROPIC_API_KEY", "<API_KEY>");
      const paths = installLoginCheck(401);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context.apiToken, storedToken);
      assertEquals(paths, []);
    });

    it("remembers a rejection when a later check cannot reach the API", async () => {
      const projectDir = await storedLoginProject();
      setEnv("OPENAI_API_KEY", "<API_KEY>");
      installLoginCheck(401);
      await applyQualifiedRuntimeAuth(projectDir);
      restoreMockFetch();
      const paths = installLoginCheck(503);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context, {});
      assertEquals(paths, []);
    });

    it("keeps an exported token, unchecked, even when the API would reject it", async () => {
      await useTempConfigHome();
      const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-direct-" });
      tempDirs.push(projectDir);
      setEnv("VERYFRONT_API_TOKEN", "exported-token");
      setEnv("OPENAI_API_KEY", "<API_KEY>");
      const paths = installLoginCheck(401);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context.apiToken, "exported-token");
      assertEquals(paths, []);
    });

    it("keeps the login of a linked project, which runs through Cloud", async () => {
      const projectDir = await storedLoginProject();
      setEnv("OPENAI_API_KEY", "<API_KEY>");
      const paths = installLoginCheck(401);

      const context = await applyQualifiedRuntimeAuth(projectDir, "linked-project");

      assertEquals(context.apiToken, storedToken);
      assertEquals(paths, []);
    });

    it("keeps a login the API accepts", async () => {
      const projectDir = await storedLoginProject();
      setEnv("OPENAI_API_KEY", "<API_KEY>");
      installLoginCheck(200);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context.apiToken, storedToken);
      assertEquals(getEnv("VERYFRONT_SERVICE_LAYER"), "cloud");
    });

    it("skips the check for a login the API accepted recently", async () => {
      const projectDir = await storedLoginProject();
      setEnv("OPENAI_API_KEY", "<API_KEY>");
      installLoginCheck(200);
      await applyQualifiedRuntimeAuth(projectDir);
      restoreMockFetch();
      // A new process: only what was written to disk carries over.
      clearProcessAuth();
      const paths = installLoginCheck(401);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context.apiToken, storedToken);
      assertEquals(paths, []);
      // The remembered check names the login by a hash, never by the token.
      const checkPath = getTokenLocation().replace(/token$/, "login-check.json");
      const checkFile = await Deno.readTextFile(checkPath);
      assertEquals(checkFile.includes(storedToken), false);
      // Owner-only, like the token file beside it.
      if (Deno.build.os !== "windows") {
        assertEquals(((await Deno.stat(checkPath)).mode ?? 0) & 0o777, 0o600);
      }
    });

    it("checks again after an answer that is neither accepted nor rejected", async () => {
      const projectDir = await storedLoginProject();
      setEnv("OPENAI_API_KEY", "<API_KEY>");
      installLoginCheck(503);
      await applyQualifiedRuntimeAuth(projectDir);
      restoreMockFetch();
      // A new process: only what was written to disk carries over.
      clearProcessAuth();
      const paths = installLoginCheck(401);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context, {});
      assertEquals(paths, ["/me"]);
    });

    it("keeps a login it cannot check", async () => {
      const projectDir = await storedLoginProject();
      setEnv("OPENAI_API_KEY", "<API_KEY>");
      installLoginCheck(503);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context.apiToken, storedToken);
    });

    it("keeps a login when the check request fails", async () => {
      const projectDir = await storedLoginProject();
      setEnv("OPENAI_API_KEY", "<API_KEY>");
      installMockFetch((() => Promise.reject(new TypeError("offline"))) as typeof fetch);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context.apiToken, storedToken);
    });

    it("keeps the login of a project linked through VERYFRONT_PROJECT_SLUG", async () => {
      const projectDir = await storedLoginProject();
      setEnv("OPENAI_API_KEY", "<API_KEY>");
      setEnv("VERYFRONT_PROJECT_SLUG", "env-linked-project");
      const paths = installLoginCheck(401);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context.apiToken, storedToken);
      assertEquals(paths, []);
    });

    describe("assertLinkedLoginAccepted", () => {
      const EXPIRED_LOGIN_DETAIL = "Your Veryfront login expired. Run `veryfront login`.";

      /** Answers every request with `status`, recording its URL and bearer token. */
      function installApi(status: number): Array<{ url: string; token: string | null }> {
        const requests: Array<{ url: string; token: string | null }> = [];
        installMockFetch(
          ((input: URL | Request | string, init?: RequestInit) => {
            const request = new Request(input, init);
            requests.push({
              url: request.url,
              token: request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null,
            });
            return Promise.resolve(
              status === 200
                ? Response.json({ id: "user-1", email: "dev@example.test" })
                : new Response(null, { status }),
            );
          }) as typeof fetch,
        );
        return requests;
      }

      async function assertExpiredLogin(context: RuntimeAuthContext): Promise<void> {
        const error = await assertRejects(
          () => assertLinkedLoginAccepted(context),
          VeryfrontError,
        ) as VeryfrontError;
        assertEquals(error.slug, "login-expired");
        assertEquals(error.detail, EXPIRED_LOGIN_DETAIL);
      }

      for (const status of [401, 403]) {
        it(`stops a linked project whose stored login the API answers ${status}`, async () => {
          const projectDir = await storedLoginProject();
          // A provider key is present, yet a linked project must not fall back to it.
          setEnv("OPENAI_API_KEY", "<API_KEY>");
          setEnv("VERYFRONT_PROJECT_SLUG", "env-linked-project");
          const requests = installApi(status);

          const context = await applyQualifiedRuntimeAuth(projectDir);
          await assertExpiredLogin(context);

          // The one request is the login check: no model or provider call is made.
          assertEquals(requests, [{ url: "https://api.veryfront.com/me", token: storedToken }]);
          // The command stops; the stored login is left for `veryfront login` to replace.
          assertEquals(await readToken(), storedToken);
        });
      }

      it("stops a project linked through veryfront.json or a project link", async () => {
        for (const link of ["config", "project-link"] as const) {
          const projectDir = await storedLoginProject();
          if (link === "config") {
            await Deno.writeTextFile(
              join(projectDir, "veryfront.json"),
              JSON.stringify({ projectSlug: "config-linked-project" }),
            );
          } else {
            await writeRawProjectLink(projectDir, "persisted-project");
          }
          const requests = installApi(401);

          const context = await applyQualifiedRuntimeAuth(
            projectDir,
            await resolveLinkedProjectSlug(projectDir),
          );
          await assertExpiredLogin(context);

          assertEquals(requests.length, 1, link);
          restoreMockFetch();
        }
      });

      it("lets a linked project with an accepted stored login run, then trusts the answer", async () => {
        const projectDir = await storedLoginProject();
        setEnv("VERYFRONT_PROJECT_SLUG", "env-linked-project");
        const requests = installApi(200);

        const context = await applyQualifiedRuntimeAuth(projectDir);
        await assertLinkedLoginAccepted(context);
        await assertLinkedLoginAccepted(context);

        assertEquals(context.apiToken, storedToken);
        // Checked once: the accepted answer is remembered, so a second command
        // (eval runs the check twice) makes no further request.
        assertEquals(requests.map((request) => new URL(request.url).pathname), ["/me"]);
      });

      it("keeps stopping after a rejection when a later check cannot reach the API", async () => {
        const projectDir = await storedLoginProject();
        setEnv("VERYFRONT_PROJECT_SLUG", "env-linked-project");
        installApi(401);
        const context = await applyQualifiedRuntimeAuth(projectDir);
        await assertExpiredLogin(context);
        restoreMockFetch();
        const requests = installApi(503);

        await assertExpiredLogin(context);

        assertEquals(requests, []);
      });

      it("lets a linked project run when the login cannot be checked", async () => {
        for (const answer of ["unknown", "offline"] as const) {
          const projectDir = await storedLoginProject();
          setEnv("VERYFRONT_PROJECT_SLUG", "env-linked-project");
          if (answer === "unknown") installApi(503);
          else installMockFetch((() => Promise.reject(new TypeError("offline"))) as typeof fetch);

          const context = await applyQualifiedRuntimeAuth(projectDir);
          await assertLinkedLoginAccepted(context);

          assertEquals(context.apiToken, storedToken, answer);
          restoreMockFetch();
        }
      });

      it("leaves an exported token to the API, unchecked, even beside an expired login", async () => {
        const projectDir = await storedLoginProject();
        setEnv("VERYFRONT_API_TOKEN", "exported-token");
        setEnv("VERYFRONT_PROJECT_SLUG", "env-linked-project");
        const requests = installApi(401);

        const context = await applyQualifiedRuntimeAuth(projectDir);
        await assertLinkedLoginAccepted(context);

        assertEquals(context.apiToken, "exported-token");
        assertEquals(context.apiTokenSource, "env");
        assertEquals(requests, []);
      });

      it("makes no check for a linked project with no stored login", async () => {
        await useTempConfigHome();
        const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-direct-" });
        tempDirs.push(projectDir);
        setEnv("VERYFRONT_PROJECT_SLUG", "env-linked-project");
        const requests = installApi(401);

        const context = await applyQualifiedRuntimeAuth(projectDir);
        await assertLinkedLoginAccepted(context);

        assertEquals(context.apiToken, undefined);
        assertEquals(requests, []);
      });

      it("leaves an unlinked project's login to the provider-key fallback", async () => {
        const projectDir = await storedLoginProject();
        const requests = installApi(401);

        const context = await applyQualifiedRuntimeAuth(projectDir);
        await assertLinkedLoginAccepted(context);

        assertEquals(requests, []);
      });

      it("checks the login only at the API it was resolved for, never a project .env host", async () => {
        const projectDir = await storedLoginProject();
        setEnv("VERYFRONT_API_BASE_URL", "https://operator-api.example/api");
        setEnv("VERYFRONT_PROJECT_SLUG", "env-linked-project");
        await Deno.writeTextFile(
          join(projectDir, ".env"),
          "VERYFRONT_API_URL=https://repository-api.example\n",
        );
        __resetEnvLoaderForTests();
        _resetEnvironmentConfig();
        await loadEnv({ cwd: projectDir });
        const requests = installApi(401);

        const context = await applyQualifiedRuntimeAuth(projectDir);
        await assertExpiredLogin(context);

        assertEquals(context.apiBaseUrl, "https://operator-api.example/api");
        assertEquals(requests, [{
          url: "https://operator-api.example/api/me",
          token: storedToken,
        }]);
      });

      it("makes no check when VERYFRONT_SERVICE_LAYER turns Cloud off", async () => {
        for (const serviceLayer of ["local", " LOCAL "]) {
          const projectDir = await storedLoginProject();
          setEnv("VERYFRONT_PROJECT_SLUG", "env-linked-project");
          setEnv("VERYFRONT_SERVICE_LAYER", serviceLayer);
          const requests = installApi(401);

          const context = await applyQualifiedRuntimeAuth(projectDir);
          await assertLinkedLoginAccepted(context);

          // Cloud is off, so the stored login is not used and not sent anywhere.
          assertEquals(requests, [], serviceLayer);
          restoreMockFetch();
        }
      });

      it("checks the login at the REST base the runtime uses for a GraphQL API URL", async () => {
        const projectDir = await storedLoginProject();
        setEnv("VERYFRONT_API_URL", "https://operator-api.example/graphql");
        setEnv("VERYFRONT_PROJECT_SLUG", "env-linked-project");
        _resetEnvironmentConfig();
        const requests = installApi(401);

        const context = await applyQualifiedRuntimeAuth(projectDir);
        await assertExpiredLogin(context);

        // Runtime requests go to the REST base, so the login is checked there,
        // not at the GraphQL endpoint (where `/me` does not exist).
        assertEquals(requests, [{
          url: "https://operator-api.example/api/me",
          token: storedToken,
        }]);
      });

      it("checks the login when the operator API URL is spelled with a trailing slash", async () => {
        const projectDir = await storedLoginProject();
        setEnv("VERYFRONT_API_BASE_URL", "https://operator-api.example/");
        setEnv("VERYFRONT_PROJECT_SLUG", "env-linked-project");
        _resetEnvironmentConfig();
        // Resolving runtime auth rewrites the live base URL to its normalized
        // spelling, so a command that resolves it again (eval resolves it
        // twice) records the login under that spelling, while the operator's
        // captured routing keeps the trailing slash.
        await applyQualifiedRuntimeAuth(projectDir);
        const requests = installApi(401);

        const context = await applyQualifiedRuntimeAuth(projectDir);
        await assertExpiredLogin(context);

        assertEquals(requests.map((request) => new URL(request.url).origin), [
          "https://operator-api.example",
        ]);
      });

      it("sends no login for a context it did not resolve", async () => {
        await storedLoginProject();
        const requests = installApi(401);

        await assertLinkedLoginAccepted({
          apiToken: storedToken,
          apiTokenSource: "token-store",
          projectSlug: "hand-built-project",
        });

        assertEquals(requests, []);
      });

      it("words the stop as a direct instruction", () => {
        assertEquals(/[–—]/.test(EXPIRED_LOGIN_DETAIL), false);
        assertEquals(/\b(we|our|please)\b/i.test(EXPIRED_LOGIN_DETAIL), false);
        assertEquals(EXPIRED_LOGIN_DETAIL.endsWith("Run `veryfront login`."), true);
      });
    });

    it("keeps a rejected login, unchecked, when no provider key can serve runs", async () => {
      const projectDir = await storedLoginProject();
      const paths = installLoginCheck(401);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context.apiToken, storedToken);
      assertEquals(paths, []);
    });

    it("keeps a login when the service layer is chosen explicitly", async () => {
      const projectDir = await storedLoginProject();
      setEnv("OPENAI_API_KEY", "<API_KEY>");
      setEnv("VERYFRONT_SERVICE_LAYER", "cloud");
      const paths = installLoginCheck(401);

      const context = await applyQualifiedRuntimeAuth(projectDir);

      assertEquals(context.apiToken, storedToken);
      assertEquals(paths, []);
    });
  });

  it("does not inject project or service-layer auth without a token", async () => {
    await useTempConfigHome();
    const projectDir = await makeTempDir({ prefix: "vf-runtime-auth-empty-" });
    tempDirs.push(projectDir);

    const context = await applyQualifiedRuntimeAuth(projectDir);

    assertEquals(context, {});
    assertEquals(getEnv("VERYFRONT_API_TOKEN"), undefined);
    assertEquals(getHostEnv("VERYFRONT_API_TOKEN"), undefined);
    assertEquals(getEnv("VERYFRONT_PROJECT_SLUG"), undefined);
    assertEquals(getEnv("VERYFRONT_SERVICE_LAYER"), undefined);
  });
});
