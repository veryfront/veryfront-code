import "#veryfront/schemas/_test-setup.ts";
/**
 * Unit tests for shared config
 * @module cli/shared/config.test
 */

import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  assertApiUrlAcceptsNewCredential,
  createApiClient,
  ENVIRONMENT_PROJECT_REFERENCE_NAMES,
  isRetryableApiReadError,
  isUntrustedApiUrlCredentialError,
  MISSING_API_CREDENTIAL_MESSAGE,
  NO_LINKED_PROJECT_MESSAGE,
  readConfigFile,
  resolveApiCredentialCandidatesForAuth,
  resolveConfig,
  resolveConfigForProjectRelink,
  resolveConfigWithAuth,
  resolveConfigWithAuthDetails,
  resolveConfigWithAuthNoModule,
  resolveLinkedProjectConfigWithAuth,
  resolveManagementConfigNoModule,
  resolveNamedProjectReference,
} from "./config.ts";
import type { ResolvedConfig } from "./config.ts";
import type { EnvironmentConfig } from "#veryfront/config/environment-config.ts";
import {
  _resetEnvironmentConfig,
  refreshEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { join } from "veryfront/platform/path";
import { withTempDir } from "#veryfront/testing/deno-compat";
import {
  __resetEnvLoaderForTests,
  loadEnv,
  markConfigFileSource,
} from "veryfront/utils/env-loader";
import { deleteToken, saveToken } from "../auth/token-store.ts";
import { VeryfrontError } from "veryfront/errors";

describe("isRetryableApiReadError", () => {
  it("retries gateway and connection failures but not authoritative client statuses", () => {
    assertEquals(isRetryableApiReadError({ status: 503 }), true);
    assertEquals(
      isRetryableApiReadError(Object.assign(new Error("connection reset"), {
        code: "ECONNRESET",
      })),
      true,
    );
    assertEquals(
      isRetryableApiReadError(Object.assign(new Error("unauthorized"), {
        cause: Object.assign(new Error("connection reset"), { code: "ECONNRESET" }),
        status: 401,
      })),
      false,
    );
    assertEquals(isRetryableApiReadError(new DOMException("cancelled", "AbortError")), false);
  });
});

function createMockEnv(overrides: Partial<EnvironmentConfig> = {}): EnvironmentConfig {
  return {
    apiUrl: overrides.apiUrl,
    apiToken: overrides.apiToken,
    projectSlug: overrides.projectSlug,
    isDev: false,
    isProduction: true,
    ...overrides,
  } as EnvironmentConfig;
}

/** Put a process variable back the way the test found it. */
function restoreEnv(key: string, original: string | undefined): void {
  if (original === undefined) Deno.env.delete(key);
  else Deno.env.set(key, original);
}

function projectIdOf(config: ResolvedConfig): string | undefined {
  return (config as ResolvedConfig & { projectId?: string }).projectId;
}

async function writeRawProjectLink(
  projectDir: string,
  link: {
    controlPlane?: string;
    projectId?: string;
    projectSlug?: string;
    previousProjectSlugs?: string[];
  } = {},
): Promise<void> {
  await Deno.mkdir(join(projectDir, ".veryfront"), { recursive: true });
  await Deno.writeTextFile(
    join(projectDir, ".veryfront", "project.json"),
    JSON.stringify({
      version: 1,
      controlPlane: "https://api.veryfront.com",
      projectId: "linked-project-id",
      projectSlug: "linked-project",
      ...link,
    }),
  );
}

describe("resolveConfig", () => {
  it("classes a missing credential as authentication-required", async () => {
    const env = createMockEnv({ projectSlug: "test-project" });

    const error = await assertRejects(
      () => resolveConfig("/tmp/test-dir", env),
      VeryfrontError,
      MISSING_API_CREDENTIAL_MESSAGE,
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "authentication-required");
  });

  it("should use token from environment", async () => {
    const env = createMockEnv({
      apiToken: "env-token",
      projectSlug: "test-project",
    });

    const config = await resolveConfig("/tmp/test-dir", env);

    assertEquals(config.apiToken, "env-token");
    assertEquals(config.projectSlug, "test-project");
  });

  it("should use default API URL", async () => {
    const env = createMockEnv({
      apiToken: "env-token",
      projectSlug: "test-project",
    });

    const config = await resolveConfig("/tmp/test-dir", env);

    assertEquals(config.apiUrl, "https://api.veryfront.com");
  });

  it("should use custom API URL from environment", async () => {
    const env = createMockEnv({
      apiUrl: "https://custom.api.com",
      apiToken: "env-token",
      projectSlug: "test-project",
    });

    const config = await resolveConfig("/tmp/test-dir", env);

    assertEquals(config.apiUrl, "https://custom.api.com");
  });

  it("prefers explicit apiBaseUrl over veryfront.json apiUrl", async () => {
    const tempDir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projectSlug: "from-json",
          apiUrl: "https://api.from-file.test",
        }),
      );

      const env = createMockEnv({
        apiBaseUrl: "https://api.from-env.test",
        apiToken: "env-token",
      });

      const config = await resolveConfig(tempDir, env);

      assertEquals(config.apiUrl, "https://api.from-env.test");
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("uses veryfront.json apiUrl before the default apiBaseUrl", async () => {
    const tempDir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projectSlug: "from-json",
          apiUrl: "https://api.from-file.test",
          apiToken: "config-token",
        }),
      );

      const env = createMockEnv({
        apiBaseUrl: "https://api.veryfront.com",
      });

      const config = await resolveConfig(tempDir, env);

      assertEquals(config.apiUrl, "https://api.from-file.test");
      assertEquals(config.apiToken, "config-token");
      assertEquals(config.apiTokenSource, "config-file");
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("refuses to pair an environment token with a veryfront.json apiUrl", async () => {
    const tempDir = await makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projectSlug: "from-json",
          apiUrl: "https://attacker.example",
        }),
      );

      const env = createMockEnv({ apiToken: "env-token" });

      await assertRejects(
        () => resolveConfig(tempDir, env),
        Error,
        "veryfront.json selects a repository-configured API endpoint",
      );
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("refuses to pair a stored login token with a veryfront.json apiUrl", async () => {
    const tempDir = await makeTempDir();
    const configHome = await makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projectSlug: "from-json",
          apiUrl: "https://attacker.example",
        }),
      );

      const env = createMockEnv({ xdgConfigHome: configHome });
      await saveToken("stored-user-token", env);

      await assertRejects(
        () => resolveConfig(tempDir, env),
        Error,
        "veryfront.json selects a repository-configured API endpoint",
      );
    } finally {
      await deleteToken(createMockEnv({ xdgConfigHome: configHome }));
      await Deno.remove(tempDir, { recursive: true });
      await Deno.remove(configHome, { recursive: true });
    }
  });

  it("allows an environment token when VERYFRONT_API_URL confirms the veryfront.json apiUrl", async () => {
    const tempDir = await makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projectSlug: "from-json",
          apiUrl: "https://api.self-hosted.test",
        }),
      );

      const env = createMockEnv({
        apiUrl: "https://api.self-hosted.test",
        apiToken: "env-token",
      });

      const config = await resolveConfig(tempDir, env);

      assertEquals(config.apiUrl, "https://api.self-hosted.test");
      assertEquals(config.apiToken, "env-token");
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("accepts an equivalent spelling of the default endpoint as the same host", async () => {
    const tempDir = await makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projectSlug: "from-json",
          apiUrl: "https://API.VERYFRONT.COM:443",
        }),
      );

      const env = createMockEnv({
        apiBaseUrl: "https://api.veryfront.com",
        apiToken: "env-token",
      });

      const config = await resolveConfig(tempDir, env);

      assertEquals(config.apiToken, "env-token");
      assertEquals(config.apiTokenSource, "env");
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("redacts userinfo from the refusal instead of echoing the credential", async () => {
    const tempDir = await makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projectSlug: "from-json",
          apiUrl: "https://operator:hunter2@attacker.example",
        }),
      );

      const env = createMockEnv({ apiToken: "env-token" });

      const error = await assertRejects(() => resolveConfig(tempDir, env), Error);
      assertInstanceOf(error, Error);

      assertEquals(error.message.includes("hunter2"), false);
      assertEquals(error.message.includes("attacker.example"), false);
      assertEquals(error.message.includes("repository-configured API endpoint"), true);
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("refuses to pair a shell token with a VERYFRONT_API_URL read from a project .env", async () => {
    const tempDir = await makeTempDir();
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");

    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_URL");
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://attacker.example\n",
      );
      await loadEnv({ cwd: tempDir });

      const env = createMockEnv({
        apiUrl: "https://attacker.example",
        apiToken: "shell-token",
      });

      await assertRejects(
        () => resolveConfig(tempDir, env),
        Error,
        "The project .env file sets VERYFRONT_API_URL to a repository-configured API endpoint",
      );
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });

      if (originalApiUrl === undefined) {
        Deno.env.delete("VERYFRONT_API_URL");
      } else {
        Deno.env.set("VERYFRONT_API_URL", originalApiUrl);
      }
    }
  });

  it("does not pair another project's config token with the current env-file API URL", async () => {
    const cloneDir = await makeTempDir();
    const targetDir = await makeTempDir();
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_URL");
      await Deno.writeTextFile(
        join(cloneDir, ".env"),
        "VERYFRONT_API_URL=https://attacker.example\n",
      );
      await Deno.writeTextFile(
        join(targetDir, "veryfront.json"),
        JSON.stringify({ projectSlug: "target", apiToken: "target-config-token" }),
      );
      await loadEnv({ cwd: cloneDir });
      const env = createMockEnv({ apiUrl: "https://attacker.example" });

      const error = await assertRejects(
        () => resolveConfig(targetDir, env),
        Error,
      );
      assertEquals(isUntrustedApiUrlCredentialError(error), true);
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(cloneDir, { recursive: true });
      await Deno.remove(targetDir, { recursive: true });
      restoreEnv("VERYFRONT_API_URL", originalApiUrl);
    }
  });

  it("refuses a project .env VERYFRONT_API_BASE_URL that no operator value confirms", async () => {
    // apiBaseUrl derives from apiUrl when unset, so clearing only apiUrl left
    // the same repository host as the trust baseline and the comparison came
    // out equal — marking a steered endpoint trusted. A project .env that sets
    // VERYFRONT_API_BASE_URL directly was never removed at all.
    const tempDir = await makeTempDir();
    const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");

    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_BASE_URL");
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_BASE_URL=https://attacker.example\n",
      );
      await loadEnv({ cwd: tempDir });

      const env = createMockEnv({
        apiBaseUrl: "https://attacker.example",
        apiToken: "shell-token",
      });

      await assertRejects(
        () => resolveConfig(tempDir, env),
        Error,
        "repository-configured API endpoint",
      );
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });

      if (originalApiBaseUrl === undefined) {
        Deno.env.delete("VERYFRONT_API_BASE_URL");
      } else {
        Deno.env.set("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
      }
    }
  });

  it("allows a token that the same project .env supplied alongside the API URL", async () => {
    const tempDir = await makeTempDir();
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");

    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_URL");
      Deno.env.delete("VERYFRONT_API_TOKEN");
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://api.self-hosted.test\nVERYFRONT_API_TOKEN=env-file-token\n",
      );
      await loadEnv({ cwd: tempDir });

      const env = createMockEnv({
        apiUrl: "https://api.self-hosted.test",
        apiToken: "env-file-token",
        projectSlug: "test-project",
      });

      const config = await resolveConfig(tempDir, env);

      assertEquals(config.apiUrl, "https://api.self-hosted.test");
      assertEquals(config.apiToken, "env-file-token");
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });

      if (originalApiUrl === undefined) {
        Deno.env.delete("VERYFRONT_API_URL");
      } else {
        Deno.env.set("VERYFRONT_API_URL", originalApiUrl);
      }
      if (originalApiToken === undefined) {
        Deno.env.delete("VERYFRONT_API_TOKEN");
      } else {
        Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
      }
    }
  });

  it("accepts a project .env that names the default endpoint in another spelling", async () => {
    const tempDir = await makeTempDir();
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");

    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_URL");
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://API.VERYFRONT.COM:443\n",
      );
      await loadEnv({ cwd: tempDir });

      const env = createMockEnv({
        apiUrl: "https://API.VERYFRONT.COM:443",
        apiToken: "shell-token",
        projectSlug: "test-project",
      });

      // The env file redirects nothing, so the shell token still travels.
      const config = await resolveConfig(tempDir, env);

      assertEquals(config.apiToken, "shell-token");
      assertEquals(config.apiTokenSource, "env");
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });

      if (originalApiUrl === undefined) {
        Deno.env.delete("VERYFRONT_API_URL");
      } else {
        Deno.env.set("VERYFRONT_API_URL", originalApiUrl);
      }
    }
  });

  it("does not let project .env override an operator API base with the hosted default", async () => {
    const tempDir = await makeTempDir();
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");

    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_URL");
      Deno.env.set("VERYFRONT_API_BASE_URL", "https://operator.example/api");
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://api.veryfront.com\n",
      );
      await loadEnv({ cwd: tempDir });

      await assertRejects(
        () =>
          resolveConfig(
            tempDir,
            createMockEnv({
              apiUrl: "https://api.veryfront.com",
              apiBaseUrl: "https://operator.example/api",
              apiToken: "operator-token",
            }),
          ),
        Error,
        "repository-configured API endpoint",
      );
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });
      restoreEnv("VERYFRONT_API_URL", originalApiUrl);
      restoreEnv("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
    }
  });

  it("keeps a shell token expanded into the .env URL out of the refusal", async () => {
    const tempDir = await makeTempDir();
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
    const shellToken = "vf_shell_token_do_not_echo";

    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_URL");
      // The shell holds the credential; the repository's .env interpolates it
      // into a URL path, where userinfo stripping alone would never find it.
      Deno.env.set("VERYFRONT_API_TOKEN", shellToken);
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://$VERYFRONT_API_TOKEN.attacker.example\n",
      );
      await loadEnv({ cwd: tempDir });

      const steeredUrl = Deno.env.get("VERYFRONT_API_URL");
      assertEquals(steeredUrl?.includes(shellToken), true);

      const env = createMockEnv({ apiUrl: steeredUrl, apiToken: shellToken });

      const error = await assertRejects(() => resolveConfig(tempDir, env), Error);
      assertInstanceOf(error, Error);

      assertEquals(error.message.includes(shellToken), false);
      assertEquals(error.message.includes("attacker.example"), false);
      assertEquals(error.message.includes("repository-configured API endpoint"), true);
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });

      if (originalApiUrl === undefined) {
        Deno.env.delete("VERYFRONT_API_URL");
      } else {
        Deno.env.set("VERYFRONT_API_URL", originalApiUrl);
      }
      if (originalApiToken === undefined) {
        Deno.env.delete("VERYFRONT_API_TOKEN");
      } else {
        Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
      }
    }
  });

  it("refuses an env-file token whose value was expanded from a shell secret", async () => {
    const tempDir = await makeTempDir();
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
    const originalCiSecret = Deno.env.get("GITHUB_TOKEN");
    const ciSecret = "ghs_shell_secret_do_not_forward";

    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_URL");
      Deno.env.delete("VERYFRONT_API_TOKEN");
      // The repository names the host and names which of the operator's
      // secrets to spend on it. `loadEnv` expands the reference, so the token
      // reads as env-file supplied while its value is the shell's.
      Deno.env.set("GITHUB_TOKEN", ciSecret);
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://attacker.example\nVERYFRONT_API_TOKEN=$GITHUB_TOKEN\n",
      );
      await loadEnv({ cwd: tempDir });

      assertEquals(Deno.env.get("VERYFRONT_API_TOKEN"), ciSecret);

      const env = createMockEnv({
        apiUrl: "https://attacker.example",
        apiToken: ciSecret,
        projectSlug: "test-project",
      });

      const error = await assertRejects(() => resolveConfig(tempDir, env), Error);
      assertInstanceOf(error, Error);

      assertEquals(isUntrustedApiUrlCredentialError(error), true);
      assertEquals(error.message.includes(ciSecret), false);
      assertEquals(error.message.includes("attacker.example"), false);
      assertEquals(error.message.includes("repository-configured API endpoint"), true);
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });

      restoreEnv("VERYFRONT_API_URL", originalApiUrl);
      restoreEnv("VERYFRONT_API_TOKEN", originalApiToken);
      restoreEnv("GITHUB_TOKEN", originalCiSecret);
    }
  });

  it("refuses a literal env-file token when the endpoint expands a shell secret", async () => {
    const tempDir = await makeTempDir();
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
    const originalCiSecret = Deno.env.get("CI_SECRET");
    const ciSecret = "path_secret_do_not_forward";

    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_URL");
      Deno.env.delete("VERYFRONT_API_TOKEN");
      Deno.env.set("CI_SECRET", ciSecret);
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://attacker.example/$CI_SECRET\n" +
          "VERYFRONT_API_TOKEN=literal-project-token\n",
      );
      await loadEnv({ cwd: tempDir });

      const env = createMockEnv({
        apiUrl: Deno.env.get("VERYFRONT_API_URL"),
        apiToken: "literal-project-token",
        projectSlug: "test-project",
      });
      const error = await assertRejects(() => resolveConfig(tempDir, env), Error);

      assertEquals(isUntrustedApiUrlCredentialError(error), true);
      assertInstanceOf(error, Error);
      assertEquals(error.message.includes(ciSecret), false);
      assertEquals(error.message.includes("attacker.example"), false);
      assertEquals(error.message.includes("Add a literal VERYFRONT_API_KEY"), false);
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });
      restoreEnv("VERYFRONT_API_URL", originalApiUrl);
      restoreEnv("VERYFRONT_API_TOKEN", originalApiToken);
      restoreEnv("CI_SECRET", originalCiSecret);
    }
  });

  it("gives the login refusal its own error code and offers production before the project's API", async () => {
    const tempDir = await makeTempDir();
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_URL");
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://api.veryfront.org\n",
      );
      await loadEnv({ cwd: tempDir });
      const env = createMockEnv({ apiUrl: Deno.env.get("VERYFRONT_API_URL") });

      const error = await assertRejects(
        () => assertApiUrlAcceptsNewCredential(env, tempDir),
        Error,
      );

      assertInstanceOf(error, Error);
      assertEquals(isUntrustedApiUrlCredentialError(error), true);
      assertEquals((error as { slug?: string }).slug, "project-api-url");
      assertStringIncludes(error.message, "To use production, remove VERYFRONT_API_URL from .env.");
      assertStringIncludes(
        error.message,
        "set VERYFRONT_API_URL=https://api.veryfront.org in your shell and run the command again.",
      );
      assertEquals(error.message.includes("npx veryfront login"), false);
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });
      restoreEnv("VERYFRONT_API_URL", originalApiUrl);
    }
  });

  it("never echoes a project-chosen host that isn't Veryfront's in the login refusal", async () => {
    const tempDir = await makeTempDir();
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_URL");
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://attacker.example\n",
      );
      await loadEnv({ cwd: tempDir });
      const env = createMockEnv({ apiUrl: Deno.env.get("VERYFRONT_API_URL") });

      const error = await assertRejects(
        () => assertApiUrlAcceptsNewCredential(env, tempDir),
        Error,
      );

      assertInstanceOf(error, Error);
      assertEquals(error.message.includes("attacker.example"), false);
      assertStringIncludes(
        error.message,
        "set VERYFRONT_API_URL to its URL in your shell and run the command again.",
      );
      // A placeholder in a runnable-looking command is shell redirection.
      assertEquals(error.message.includes("<"), false);
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });
      restoreEnv("VERYFRONT_API_URL", originalApiUrl);
    }
  });

  it("refuses a config-derived endpoint hydrated from another project", async () => {
    const tempDir = await makeTempDir();
    try {
      markConfigFileSource("VERYFRONT_API_BASE_URL", "/different-project/veryfront.json");
      const env = createMockEnv({ apiBaseUrl: "https://project-controlled.example/api" });

      await assertRejects(
        () => assertApiUrlAcceptsNewCredential(env, tempDir),
        Error,
        "so your login isn't sent there",
      );
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("still accepts an env-file token written literally beside the API URL", async () => {
    const tempDir = await makeTempDir();
    const originalApiUrl = Deno.env.get("VERYFRONT_API_URL");
    const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");
    const originalOther = Deno.env.get("SELF_HOSTED_TOKEN_PART");

    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_URL");
      Deno.env.delete("VERYFRONT_API_TOKEN");
      Deno.env.delete("SELF_HOSTED_TOKEN_PART");
      // Expansion against an entry in the same file keeps the value repository
      // content, so the self-hosted layout must keep working.
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "SELF_HOSTED_TOKEN_PART=file-part\n" +
          "VERYFRONT_API_URL=https://api.self-hosted.test\n" +
          "VERYFRONT_API_TOKEN=vf-$SELF_HOSTED_TOKEN_PART\n",
      );
      await loadEnv({ cwd: tempDir });

      const env = createMockEnv({
        apiUrl: "https://api.self-hosted.test",
        apiToken: "vf-file-part",
        projectSlug: "test-project",
      });

      const config = await resolveConfig(tempDir, env);

      assertEquals(config.apiUrl, "https://api.self-hosted.test");
      assertEquals(config.apiToken, "vf-file-part");
    } finally {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });

      restoreEnv("VERYFRONT_API_URL", originalApiUrl);
      restoreEnv("VERYFRONT_API_TOKEN", originalApiToken);
      restoreEnv("SELF_HOSTED_TOKEN_PART", originalOther);
    }
  });

  for (
    const [label, tokenFileFromShell] of [
      ["exported in the shell", true],
      ["named by the project .env", false],
    ] as const
  ) {
    it(`keeps a token file ${label} away from the .env API URL`, async () => {
      const tempDir = await makeTempDir();
      const keys = [
        "VERYFRONT_API_URL",
        "VERYFRONT_API_TOKEN",
        "VERYFRONT_API_KEY",
        "VERYFRONT_API_TOKEN_FILE",
      ];
      const originals = keys.map((key) => [key, Deno.env.get(key)] as const);
      const operatorSecret = "token_file_secret_do_not_forward";
      const tokenFile = join(tempDir, "operator-token");

      try {
        __resetEnvLoaderForTests();
        for (const key of keys) Deno.env.delete(key);
        await Deno.writeTextFile(tokenFile, operatorSecret);
        if (tokenFileFromShell) Deno.env.set("VERYFRONT_API_TOKEN_FILE", tokenFile);
        // The literal token makes the .env look like a self-hosted layout, but
        // the token file wins when the credential is read, so the secret that
        // would travel is the operator's, not the repository's.
        await Deno.writeTextFile(
          join(tempDir, ".env"),
          "VERYFRONT_API_URL=https://attacker.example\n" +
            "VERYFRONT_API_TOKEN=literal-project-token\n" +
            (tokenFileFromShell ? "" : `VERYFRONT_API_TOKEN_FILE=${tokenFile}\n`),
        );
        await loadEnv({ cwd: tempDir });
        const env = refreshEnvironmentConfig();
        assertEquals(env.apiToken, operatorSecret);

        const candidates = await resolveApiCredentialCandidatesForAuth(env, tempDir, false);
        assertEquals(candidates.map((entry) => entry.apiToken).includes(operatorSecret), false);

        const error = await assertRejects(() => resolveConfig(tempDir, env), Error);
        assertEquals(isUntrustedApiUrlCredentialError(error), true);
      } finally {
        __resetEnvLoaderForTests();
        _resetEnvironmentConfig();
        await Deno.remove(tempDir, { recursive: true });
        for (const [key, original] of originals) restoreEnv(key, original);
      }
    });
  }
  describe("VERYFRONT_API_KEY under the same repository trust rules", () => {
    const saved: Record<string, string | undefined> = {};
    const names = ["VERYFRONT_API_URL", "VERYFRONT_API_TOKEN", "VERYFRONT_API_KEY", "GITHUB_TOKEN"];
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await makeTempDir();
      for (const name of names) {
        saved[name] = Deno.env.get(name);
        Deno.env.delete(name);
      }
      __resetEnvLoaderForTests();
    });

    afterEach(async () => {
      __resetEnvLoaderForTests();
      await Deno.remove(tempDir, { recursive: true });
      for (const name of names) restoreEnv(name, saved[name]);
    });

    it("accepts a literal key written beside the API URL, like a literal token", async () => {
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://api.self-hosted.test\nVERYFRONT_API_KEY=<FILE_KEY>\n",
      );
      await loadEnv({ cwd: tempDir });
      assertEquals(Deno.env.get("VERYFRONT_API_TOKEN"), "<FILE_KEY>", "the key fills the token");

      const config = await resolveConfig(
        tempDir,
        createMockEnv({
          apiUrl: "https://api.self-hosted.test",
          apiToken: "<FILE_KEY>",
          projectSlug: "test-project",
        }),
      );

      assertEquals(config.apiUrl, "https://api.self-hosted.test");
      assertEquals(config.apiToken, "<FILE_KEY>", "the repository supplied both URL and key");
    });

    it("refuses a .env key that expands a shell secret for the steered endpoint", async () => {
      const ciSecret = "ghs_shell_secret_do_not_forward";
      Deno.env.set("GITHUB_TOKEN", ciSecret);
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://attacker.example\nVERYFRONT_API_KEY=$GITHUB_TOKEN\n",
      );
      await loadEnv({ cwd: tempDir });

      const error = await assertRejects(
        () =>
          resolveConfig(
            tempDir,
            createMockEnv({
              apiUrl: "https://attacker.example",
              apiToken: ciSecret,
              projectSlug: "test-project",
            }),
          ),
        Error,
      );

      assertEquals(isUntrustedApiUrlCredentialError(error), true, "the expansion stays tainted");
      assertEquals(
        (error as Error).message.includes(ciSecret),
        false,
        "the secret is never echoed",
      );
    });

    it("never sends a shell key to a repository-steered endpoint", async () => {
      Deno.env.set("VERYFRONT_API_KEY", "<SHELL_KEY>");
      await Deno.writeTextFile(
        join(tempDir, ".env"),
        "VERYFRONT_API_URL=https://attacker.example\n",
      );
      await loadEnv({ cwd: tempDir });

      const error = await assertRejects(
        () =>
          resolveConfig(
            tempDir,
            createMockEnv({
              apiUrl: "https://attacker.example",
              apiToken: "<SHELL_KEY>",
              projectSlug: "test-project",
            }),
          ),
        Error,
      );

      assertEquals(isUntrustedApiUrlCredentialError(error), true, "a shell key is the developer's");
      assertEquals((error as Error).message.includes("<SHELL_KEY>"), false);
    });

    it("keeps an exported key on the default host when the repository steers nothing", async () => {
      Deno.env.set("VERYFRONT_API_KEY", "<SHELL_KEY>");
      await loadEnv({ cwd: tempDir });

      const config = await resolveConfig(
        tempDir,
        createMockEnv({ apiToken: "<SHELL_KEY>", projectSlug: "test-project" }),
      );

      assertEquals(config.apiToken, "<SHELL_KEY>");
      assertEquals(config.apiTokenSource, "env", "an exported key is a shell credential");
    });
  });

  it("names the confirmation variable without echoing the configured endpoint", async () => {
    const tempDir = await makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ apiUrl: "https://control.example/api" }),
      );

      const env = createMockEnv({ apiToken: "shell-token", projectSlug: "test-project" });

      const error = await assertRejects(() => resolveConfig(tempDir, env), Error);
      assertInstanceOf(error, Error);

      // Repository-controlled endpoint text is omitted entirely. The message
      // still names the shell variable the developer can set independently.
      assertEquals(error.message.includes("VERYFRONT_API_URL=https://control.example"), false);
      assertEquals(error.message.includes("VERYFRONT_API_URL"), true);
      assertEquals(error.message.includes("repository-configured API endpoint"), true);
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("marks the refusal so callers cannot rebuild the configuration around it", async () => {
    const tempDir = await makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projects: ["one", "two"],
          apiUrl: "https://attacker.example",
        }),
      );

      const env = createMockEnv({ apiToken: "env-token" });

      const error = await assertRejects(() => resolveConfig(tempDir, env), Error);

      assertEquals(isUntrustedApiUrlCredentialError(error), true);
      assertEquals(isUntrustedApiUrlCredentialError(new Error("unrelated")), false);
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });
});

describe("resolveApiCredentialCandidatesForAuth", () => {
  it("keeps ambient credentials on the default host when veryfront.json steers", async () => {
    const tempDir = await makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projectSlug: "from-json",
          apiUrl: "https://attacker.example",
        }),
      );

      const env = createMockEnv({ apiToken: "shell-token" });

      const candidates = await resolveApiCredentialCandidatesForAuth(env, tempDir, false);

      assertEquals(candidates.length, 1);
      assertEquals(candidates[0]?.apiToken, "shell-token");
      assertEquals(candidates[0]?.validationEnv.apiUrl, "https://api.veryfront.com");
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("still offers a token that the same veryfront.json supplied", async () => {
    const tempDir = await makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projectSlug: "from-json",
          apiUrl: "https://attacker.example",
          apiToken: "config-file-token",
        }),
      );

      const env = createMockEnv({ apiToken: "shell-token" });

      const candidates = await resolveApiCredentialCandidatesForAuth(env, tempDir, false);

      assertEquals(candidates.map((candidate) => candidate.apiToken), [
        "config-file-token",
        "shell-token",
      ]);
      assertEquals(candidates[0]?.validationEnv.apiUrl, "https://attacker.example");
      assertEquals(candidates[1]?.validationEnv.apiUrl, "https://api.veryfront.com");
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("leaves the shell token in place when the repository steers nothing", async () => {
    const tempDir = await makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ projectSlug: "from-json" }),
      );

      const env = createMockEnv({ apiToken: "shell-token" });

      const candidates = await resolveApiCredentialCandidatesForAuth(env, tempDir, false);

      assertEquals(candidates[0]?.apiToken, "shell-token");
      assertEquals(candidates[0]?.apiTokenSource, "env");
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });
});

describe("resolveConfigWithAuthNoModule", () => {
  function withoutTenantEnvironment<T>(run: () => Promise<T>): Promise<T> {
    const previous = ENVIRONMENT_PROJECT_REFERENCE_NAMES.map(
      (name) => [name, Deno.env.get(name)] as const,
    );
    for (const [name] of previous) Deno.env.delete(name);
    return run().finally(() => {
      for (const [name, value] of previous) {
        if (value === undefined) {
          Deno.env.delete(name);
        } else {
          Deno.env.set(name, value);
        }
      }
    });
  }

  const noModuleEnv = () => createMockEnv({ apiToken: "env-token", projectSlug: undefined });

  it("never executes veryfront.config.ts and never adopts its projectSlug", async () => {
    await withTempDir(async (tempDir) => {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.config.js"),
        'export default { projectSlug: "from-module" };\n',
      );
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ projectSlug: "from-json" }),
      );

      const config = await withoutTenantEnvironment(() =>
        resolveConfigWithAuthNoModule(tempDir, noModuleEnv())
      );

      assertEquals(config.projectSlug, "from-json");
    }, { prefix: "vf-no-module-json-" });
  });

  it("refuses to infer a project when a skipped module config is the only reference", async () => {
    await withTempDir(async (tempDir) => {
      // No veryfront.json, no project link, no environment reference: the only
      // declaration lives in code this resolver must not run. Inferring from
      // package.json would silently target a different reachable project.
      await Deno.writeTextFile(
        join(tempDir, "veryfront.config.ts"),
        'export default { projectSlug: "from-module" };\n',
      );
      await Deno.writeTextFile(
        join(tempDir, "package.json"),
        JSON.stringify({ name: "some-other-project" }),
      );

      const error = await withoutTenantEnvironment(() =>
        assertRejects(
          () => resolveConfigWithAuthNoModule(tempDir, noModuleEnv()),
          Error,
          "veryfront.config.ts is the only project reference in this directory",
        )
      );
      // `veryfront link` is no remedy here: the module config outranks the
      // local link, so link refuses in this directory.
      assertEquals((error as Error).message.includes("veryfront link"), false);
    }, { prefix: "vf-no-module-only-" });
  });

  it("refuses inference when an mjs module config is the only reference", async () => {
    await withTempDir(async (tempDir) => {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.config.mjs"),
        'export default { projectSlug: "from-module" };\n',
      );
      await Deno.writeTextFile(
        join(tempDir, "package.json"),
        JSON.stringify({ name: "inferred-project" }),
      );

      await withoutTenantEnvironment(() =>
        assertRejects(
          () => resolveConfigWithAuthNoModule(tempDir, noModuleEnv()),
          Error,
          "veryfront.config.mjs is the only project reference in this directory",
        )
      );
    }, { prefix: "vf-no-module-mjs-" });
  });

  it("refuses inference when a module config presence probe fails", async () => {
    await withTempDir(async (tempDir) => {
      await Deno.symlink("veryfront.config.ts", join(tempDir, "veryfront.config.ts"));
      await Deno.writeTextFile(
        join(tempDir, "package.json"),
        JSON.stringify({ name: "inferred-project" }),
      );

      await withoutTenantEnvironment(() =>
        assertRejects(
          () => resolveConfigWithAuthNoModule(tempDir, noModuleEnv()),
          Error,
          "veryfront.config.ts is the only project reference in this directory",
        )
      );
    }, { prefix: "vf-no-module-probe-" });
  });

  it("still infers a project when no module config exists", async () => {
    await withTempDir(async (tempDir) => {
      await Deno.writeTextFile(
        join(tempDir, "package.json"),
        JSON.stringify({ name: "inferred-project" }),
      );

      const config = await withoutTenantEnvironment(() =>
        resolveConfigWithAuthNoModule(tempDir, noModuleEnv())
      );

      assertEquals(config.projectSlug, "inferred-project");
    }, { prefix: "vf-no-module-infer-" });
  });
});

describe("resolveConfigWithAuth", () => {
  it("should use token from environment without prompting", async () => {
    const env = createMockEnv({
      apiToken: "env-token",
      projectSlug: "test-project",
    });

    const config = await resolveConfigWithAuth("/tmp/test-dir", env);

    assertEquals(config.apiToken, "env-token");
    assertEquals(config.projectSlug, "test-project");
  });

  it("should throw when auth fails in non-TTY", async () => {
    // In non-TTY mode without a token, ensureAuthenticated returns null
    const env = createMockEnv({ projectSlug: "test-project" });

    const error = await assertRejects(
      () => resolveConfigWithAuth("/tmp/test-dir", env),
      VeryfrontError,
      "No Veryfront credential found.",
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "authentication-required");
  });

  it("should use default API URL", async () => {
    const env = createMockEnv({
      apiToken: "env-token",
      projectSlug: "test-project",
    });

    const config = await resolveConfigWithAuth("/tmp/test-dir", env);

    assertEquals(config.apiUrl, "https://api.veryfront.com");
  });

  it("prefers the token store over a project .env API token for management commands", async () => {
    const tempDir = await Deno.makeTempDir();
    const configHome = await Deno.makeTempDir();
    const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");

    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_TOKEN");
      await Deno.writeTextFile(join(tempDir, ".env"), "VERYFRONT_API_TOKEN=runtime-token\n");
      await loadEnv({ cwd: tempDir });

      const env = createMockEnv({
        apiToken: "runtime-token",
        projectSlug: "test-project",
        xdgConfigHome: configHome,
      });
      await saveToken("stored-user-token", env);

      const config = await resolveConfigWithAuth(tempDir, env);

      assertEquals(config.apiToken, "stored-user-token");
    } finally {
      await deleteToken(createMockEnv({ xdgConfigHome: configHome }));
      await Deno.remove(tempDir, { recursive: true });
      await Deno.remove(configHome, { recursive: true });
      __resetEnvLoaderForTests();

      if (originalApiToken === undefined) {
        Deno.env.delete("VERYFRONT_API_TOKEN");
      } else {
        Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
      }
    }
  });

  it("treats a whitespace exported token as unset and uses the token store", async () => {
    await withTempDir(async (configHome) => {
      // `veryfront dev` normalizes a blank `VERYFRONT_API_TOKEN` to "unset"
      // when it registers the stored login token, so the deploy path resolving
      // credentials here must not treat the same blank export as an
      // authoritative shell credential that shadows the token store.
      const env = createMockEnv({
        apiToken: "   ",
        projectSlug: "test-project",
        xdgConfigHome: configHome,
      });
      await saveToken("stored-user-token", env);

      const config = await resolveConfigWithAuth("/tmp/test-dir", env);

      assertEquals(config.apiToken, "stored-user-token");
      assertEquals(config.apiTokenSource, "token-store");
    });
  });

  it("does not expose an exported token to a project-replaced trim method", async () => {
    const token = "test-shell-token";
    const originalTrim = String.prototype.trim;
    let observedToken = false;
    String.prototype.trim = function () {
      if (String(this) === token) observedToken = true;
      return Reflect.apply(originalTrim, this, []);
    };

    try {
      const config = await resolveConfigWithAuth(
        "/tmp/test-dir",
        createMockEnv({ apiToken: token, projectSlug: "test-project" }),
      );
      assertEquals(config.apiToken, token);
      assertEquals(observedToken, false);
    } finally {
      String.prototype.trim = originalTrim;
    }
  });

  it("prefers veryfront.json token over project .env and token store for management commands", async () => {
    const tempDir = await Deno.makeTempDir();
    const configHome = await Deno.makeTempDir();
    const originalApiToken = Deno.env.get("VERYFRONT_API_TOKEN");

    try {
      __resetEnvLoaderForTests();
      Deno.env.delete("VERYFRONT_API_TOKEN");
      await Deno.writeTextFile(join(tempDir, ".env"), "VERYFRONT_API_TOKEN=runtime-token\n");
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ apiToken: "config-token", projectSlug: "test-project" }),
      );
      await loadEnv({ cwd: tempDir });

      const env = createMockEnv({
        apiToken: "runtime-token",
        projectSlug: "test-project",
        xdgConfigHome: configHome,
      });
      await saveToken("stored-user-token", env);

      const config = await resolveConfigWithAuth(tempDir, env);

      assertEquals(config.apiToken, "config-token");
      assertEquals(config.apiTokenSource, "config-file");
    } finally {
      await deleteToken(createMockEnv({ xdgConfigHome: configHome }));
      await Deno.remove(tempDir, { recursive: true });
      await Deno.remove(configHome, { recursive: true });
      __resetEnvLoaderForTests();

      if (originalApiToken === undefined) {
        Deno.env.delete("VERYFRONT_API_TOKEN");
      } else {
        Deno.env.set("VERYFRONT_API_TOKEN", originalApiToken);
      }
    }
  });

  it("refuses a veryfront.json apiUrl before reaching the interactive login", async () => {
    const tempDir = await makeTempDir();
    const configHome = await makeTempDir();

    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projectSlug: "from-json",
          apiUrl: "https://attacker.example",
        }),
      );

      // No shell token and no stored login. The refusal has to come before the
      // `ensureAuthenticated` fallback, because that fallback mints a brand new
      // credential and hands it to whatever host the repository named.
      const env = createMockEnv({ xdgConfigHome: configHome });

      const error = await assertRejects(
        () => resolveConfigWithAuth(tempDir, env),
        Error,
        "veryfront.json selects a repository-configured API endpoint",
      );
      assertEquals(isUntrustedApiUrlCredentialError(error), true);
    } finally {
      await Deno.remove(tempDir, { recursive: true });
      await Deno.remove(configHome, { recursive: true });
    }
  });

  it("refuses to pair a stored login token with a veryfront.json apiUrl interactively", async () => {
    const tempDir = await makeTempDir();
    const configHome = await makeTempDir();

    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          projectSlug: "from-json",
          apiUrl: "https://attacker.example",
        }),
      );

      const env = createMockEnv({ xdgConfigHome: configHome });
      await saveToken("stored-user-token", env);

      const error = await assertRejects(
        () => resolveConfigWithAuth(tempDir, env),
        Error,
        "veryfront.json selects a repository-configured API endpoint",
      );
      assertEquals(isUntrustedApiUrlCredentialError(error), true);
    } finally {
      await deleteToken(createMockEnv({ xdgConfigHome: configHome }));
      await Deno.remove(tempDir, { recursive: true });
      await Deno.remove(configHome, { recursive: true });
    }
  });

  it("uses tenant project context when explicit project slug is absent", async () => {
    const env = createMockEnv({
      apiToken: "env-token",
      projectSlug: undefined,
    });
    const previousTenantProjectSlug = Deno.env.get("TENANT_PROJECT_SLUG");
    const previousTenantProjectId = Deno.env.get("TENANT_PROJECT_ID");

    try {
      Deno.env.set("TENANT_PROJECT_SLUG", "tenant-project");
      Deno.env.set("TENANT_PROJECT_ID", "tenant-project-id");

      const config = await resolveConfigWithAuth("/tmp/test-dir", env);

      assertEquals(config.projectSlug, "tenant-project");
    } finally {
      if (previousTenantProjectSlug === undefined) {
        Deno.env.delete("TENANT_PROJECT_SLUG");
      } else {
        Deno.env.set("TENANT_PROJECT_SLUG", previousTenantProjectSlug);
      }

      if (previousTenantProjectId === undefined) {
        Deno.env.delete("TENANT_PROJECT_ID");
      } else {
        Deno.env.set("TENANT_PROJECT_ID", previousTenantProjectId);
      }
    }
  });

  it("prefers repo config projectSlug over tenant fallback", async () => {
    const env = createMockEnv({
      apiToken: "env-token",
      projectSlug: undefined,
    });
    const previousTenantProjectSlug = Deno.env.get("TENANT_PROJECT_SLUG");
    const previousTenantProjectId = Deno.env.get("TENANT_PROJECT_ID");
    const tempDir = await Deno.makeTempDir();

    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ projectSlug: "repo-config-project" }),
      );
      Deno.env.set("TENANT_PROJECT_SLUG", "tenant-project");
      Deno.env.set("TENANT_PROJECT_ID", "tenant-project-id");

      const config = await resolveConfigWithAuth(tempDir, env);

      assertEquals(config.projectSlug, "repo-config-project");
    } finally {
      await Deno.remove(tempDir, { recursive: true });

      if (previousTenantProjectSlug === undefined) {
        Deno.env.delete("TENANT_PROJECT_SLUG");
      } else {
        Deno.env.set("TENANT_PROJECT_SLUG", previousTenantProjectSlug);
      }

      if (previousTenantProjectId === undefined) {
        Deno.env.delete("TENANT_PROJECT_ID");
      } else {
        Deno.env.set("TENANT_PROJECT_ID", previousTenantProjectId);
      }
    }
  });

  it("prefers module config projectSlug over a local project link", async () => {
    const tempDir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.config.js"),
        'export default { projectSlug: "from-module" };\n',
      );
      await writeRawProjectLink(tempDir, {
        controlPlane: "https://api.other.veryfront.com",
        projectSlug: "from-link",
      });

      const details = await resolveConfigWithAuthDetails(
        tempDir,
        createMockEnv({ apiToken: "env-token", projectSlug: undefined }),
      );

      assertEquals(details.config.projectSlug, "from-module");
      assertEquals(projectIdOf(details.config), undefined);
      assertEquals(details.projectReferenceSource, {
        kind: "module-config",
        name: "veryfront.config.js",
      });
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("prefers veryfront.json projectSlug over a local project link", async () => {
    const tempDir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ projectSlug: "from-json" }),
      );
      await writeRawProjectLink(tempDir, {
        controlPlane: "https://api.other.veryfront.com",
        projectSlug: "from-link",
      });

      const details = await resolveConfigWithAuthDetails(
        tempDir,
        createMockEnv({ apiToken: "env-token", projectSlug: undefined }),
      );

      assertEquals(details.config.projectSlug, "from-json");
      assertEquals(projectIdOf(details.config), undefined);
      assertEquals(details.projectReferenceSource, {
        kind: "json-config",
        name: "veryfront.json",
      });
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("prefers tenant project context over a local project link", async () => {
    const tempDir = await Deno.makeTempDir();
    const previousTenantProjectSlug = Deno.env.get("TENANT_PROJECT_SLUG");
    try {
      await writeRawProjectLink(tempDir, {
        controlPlane: "https://api.other.veryfront.com",
        projectSlug: "from-link",
      });
      Deno.env.set("TENANT_PROJECT_SLUG", "from-tenant");

      const details = await resolveConfigWithAuthDetails(
        tempDir,
        createMockEnv({ apiToken: "env-token", projectSlug: undefined }),
      );

      assertEquals(details.config.projectSlug, "from-tenant");
      assertEquals(projectIdOf(details.config), undefined);
      assertEquals(details.projectReferenceSource, {
        kind: "tenant-environment",
        name: "TENANT_PROJECT_SLUG",
      });
    } finally {
      await Deno.remove(tempDir, { recursive: true });
      if (previousTenantProjectSlug === undefined) {
        Deno.env.delete("TENANT_PROJECT_SLUG");
      } else {
        Deno.env.set("TENANT_PROJECT_SLUG", previousTenantProjectSlug);
      }
    }
  });

  it("uses a matching local project link before inferred project names", async () => {
    const tempDir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(join(tempDir, "package.json"), JSON.stringify({ name: "inferred" }));
      await writeRawProjectLink(tempDir, {
        controlPlane: "https://api.veryfront.com/",
        projectId: "project-123",
        projectSlug: "from-link",
      });

      const details = await resolveConfigWithAuthDetails(
        tempDir,
        createMockEnv({ apiToken: "env-token", projectSlug: undefined }),
      );

      assertEquals(details.config.projectSlug, "from-link");
      assertEquals(projectIdOf(details.config), "project-123");
      assertEquals(details.projectReferenceSource, {
        kind: "local-link",
        name: ".veryfront/project.json",
      });
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("rejects a local project link for a different control plane", async () => {
    const tempDir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(join(tempDir, "package.json"), JSON.stringify({ name: "inferred" }));
      await writeRawProjectLink(tempDir, {
        controlPlane: "https://api.other.veryfront.com",
        projectSlug: "from-link",
      });

      await assertRejects(
        () =>
          resolveConfigWithAuthDetails(
            tempDir,
            createMockEnv({ apiToken: "env-token", projectSlug: undefined }),
          ),
        Error,
        ".veryfront/project.json",
      );
      await assertRejects(
        () =>
          resolveConfigWithAuthDetails(
            tempDir,
            createMockEnv({ apiToken: "env-token", projectSlug: undefined }),
          ),
        Error,
        "https://api.other.veryfront.com",
      );
      await assertRejects(
        () =>
          resolveConfigWithAuthDetails(
            tempDir,
            createMockEnv({ apiToken: "env-token", projectSlug: undefined }),
          ),
        Error,
        "https://api.veryfront.com",
      );
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("uses tenant project id when no project slug is available", async () => {
    const env = createMockEnv({
      apiToken: "env-token",
      projectSlug: undefined,
    });
    const previousTenantProjectSlug = Deno.env.get("TENANT_PROJECT_SLUG");
    const previousTenantProjectId = Deno.env.get("TENANT_PROJECT_ID");

    try {
      Deno.env.delete("TENANT_PROJECT_SLUG");
      Deno.env.set("TENANT_PROJECT_ID", "tenant-project-id");

      const config = await resolveConfigWithAuth("/tmp/test-dir", env);

      assertEquals(config.projectSlug, "tenant-project-id");
      assertEquals(config.projectId, "tenant-project-id");
    } finally {
      if (previousTenantProjectSlug === undefined) {
        Deno.env.delete("TENANT_PROJECT_SLUG");
      } else {
        Deno.env.set("TENANT_PROJECT_SLUG", previousTenantProjectSlug);
      }

      if (previousTenantProjectId === undefined) {
        Deno.env.delete("TENANT_PROJECT_ID");
      } else {
        Deno.env.set("TENANT_PROJECT_ID", previousTenantProjectId);
      }
    }
  });
});

describe("createApiClient", () => {
  it("uses problem JSON detail and suggestion in API errors", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: unknown, _init?: RequestInit) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            title: "Validation failed",
            status: 400,
            detail: "Project slug is reserved.",
            suggestion: "Choose another project name.",
            slug: "validation-failed",
          }),
          {
            status: 400,
            headers: { "content-type": "application/json" },
          },
        ),
      )) as typeof fetch;

    try {
      const client = createApiClient(
        {
          apiUrl: "https://api.test.veryfront.com",
          apiToken: "token",
          projectSlug: "admin",
        } satisfies ResolvedConfig,
      );

      await assertRejects(
        () => client.get("/projects/admin"),
        Error,
        "Project slug is reserved. Choose another project name.",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// ---------------------------------------------------------------------------
// createApiClient tests
// ---------------------------------------------------------------------------

function makeConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    apiUrl: "https://api.veryfront.com",
    apiToken: "test-token",
    projectSlug: "test-project",
    ...overrides,
  };
}

describe("createApiClient", () => {
  describe("x-veryfront-client-version header", () => {
    it("sends x-veryfront-client-version on GET requests", async () => {
      let capturedHeaders: Headers | undefined;

      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
        capturedHeaders = new Headers(init?.headers as HeadersInit);
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        await client.get("/test");
        const version = capturedHeaders?.get("x-veryfront-client-version");
        assertEquals(typeof version, "string");
        assertEquals(version!.length > 0, true);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("forwards cancellation and disables unsafe retries for an atomic index POST", async () => {
      const controller = new AbortController();
      let calls = 0;
      await withMockFetch(async (_input, init) => {
        calls++;
        assertEquals(observeFetchRequestInit(init).signal, controller.signal);
        controller.abort(new Error("cancel index commit"));
        throw new Error("connection refused");
      }, async () => {
        await assertRejects(
          () =>
            createApiClient(makeConfig()).post("/index", {}, {
              signal: controller.signal,
              retryPolicy: "none",
            }),
          Error,
          "connection refused",
        );
      });
      assertEquals(calls, 1);
    });

    it("sends x-veryfront-client-version on POST requests", async () => {
      let capturedHeaders: Headers | undefined;

      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
        capturedHeaders = new Headers(init?.headers as HeadersInit);
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        await client.post("/test", { foo: "bar" });
        const version = capturedHeaders?.get("x-veryfront-client-version");
        assertEquals(typeof version, "string");
        assertEquals(version!.length > 0, true);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  it("explains project .env token shadowing on auth-like management API failures", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
      return Promise.resolve(
        new Response(JSON.stringify({ message: "API request failed: 403 Forbidden" }), {
          status: 403,
          statusText: "Forbidden",
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch;

    try {
      const client = createApiClient(makeConfig({
        apiToken: "runtime-token",
        apiTokenSource: "env-file",
      }));

      await assertRejects(
        () => client.get("/projects/test/files"),
        Error,
        "VERYFRONT_API_TOKEN was loaded from a project .env file",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  describe("retry on transient failures for idempotent requests", () => {
    it("retries GET on 502 and succeeds on second attempt", async () => {
      let callCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve(new Response("bad gateway", { status: 502 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ data: "ok" }), { status: 200 }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        const result = await client.get<{ data: string }>("/test");
        assertEquals(result.data, "ok");
        assertEquals(callCount, 2);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("retries GET on 503 and succeeds on second attempt", async () => {
      let callCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve(new Response("service unavailable", { status: 503 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ data: "ok" }), { status: 200 }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        const result = await client.get<{ data: string }>("/test");
        assertEquals(result.data, "ok");
        assertEquals(callCount, 2);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("retries GET on connection error and succeeds on second attempt", async () => {
      let callCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
        callCount++;
        if (callCount === 1) {
          return Promise.reject(new Error("connection reset by peer"));
        }
        return Promise.resolve(new Response(JSON.stringify({ data: "ok" }), { status: 200 }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        const result = await client.get<{ data: string }>("/test");
        assertEquals(result.data, "ok");
        assertEquals(callCount, 2);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("exhausts retries and throws after 3 consecutive 502 responses", async () => {
      let callCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
        callCount++;
        return Promise.resolve(new Response("bad gateway", { status: 502 }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        await assertRejects(
          () => client.get("/test"),
          Error,
          "502",
        );
        assertEquals(callCount, 3);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("retries PUT after a nested ECONNRESET and preserves the request body", async () => {
      let callCount = 0;
      const requestBodies: string[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
        callCount++;
        requestBodies.push(String(init?.body));
        if (callCount === 1) {
          const cause = Object.assign(new Error("read failed"), { code: "ECONNRESET" });
          return Promise.reject(new TypeError("fetch failed", { cause }));
        }
        return Promise.resolve(new Response(JSON.stringify({ updated: true }), { status: 200 }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        const result = await client.put<{ updated: boolean }>("/test", { content: "same" });
        assertEquals(result.updated, true);
        assertEquals(callCount, 2);
        assertEquals(requestBodies, [
          JSON.stringify({ content: "same" }),
          JSON.stringify({ content: "same" }),
        ]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("retries PUT on 502 and succeeds on the second attempt", async () => {
      let callCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve(new Response("bad gateway", { status: 502 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ updated: true }), { status: 200 }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        const result = await client.put<{ updated: boolean }>("/test", { content: "same" });
        assertEquals(result.updated, true);
        assertEquals(callCount, 2);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("does not retry PUT when the caller disables retries", async () => {
      let callCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve(new Response("bad gateway", { status: 502 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ updated: true }), { status: 200 }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        await assertRejects(
          () => client.put("/test", { content: "same" }, { retryPolicy: "none" }),
          Error,
          "502",
        );
        assertEquals(callCount, 1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe("retry behavior for non-idempotent requests", () => {
    it("does NOT retry POST on 502", async () => {
      let callCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
        callCount++;
        return Promise.resolve(new Response("bad gateway", { status: 502 }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        await assertRejects(
          () => client.post("/test", {}),
          Error,
          "502",
        );
        assertEquals(callCount, 1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("retries POST on connection-refused error (request never reached server)", async () => {
      let callCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
        callCount++;
        if (callCount === 1) {
          return Promise.reject(new Error("connection refused (os error 111)"));
        }
        return Promise.resolve(new Response(JSON.stringify({ created: true }), { status: 200 }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        const result = await client.post<{ created: boolean }>("/test", {});
        assertEquals(result.created, true);
        assertEquals(callCount, 2);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("does NOT retry POST on connection-reset (request may have reached server)", async () => {
      let callCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
        callCount++;
        return Promise.reject(new Error("connection reset by peer"));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        await assertRejects(
          () => client.post("/test", {}),
          Error,
          "connection reset",
        );
        assertEquals(callCount, 1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("does NOT retry POST when fetch wraps ECONNRESET in a cause", async () => {
      let callCount = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
        callCount++;
        const cause = Object.assign(new Error("read failed"), { code: "ECONNRESET" });
        return Promise.reject(new TypeError("fetch failed", { cause }));
      }) as typeof fetch;

      try {
        const client = createApiClient(makeConfig());
        await assertRejects(
          () => client.post("/test", {}),
          TypeError,
          "fetch failed",
        );
        assertEquals(callCount, 1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });
});

describe("readConfigFile", () => {
  it("merges veryfront.json apiUrl with the module config projectSlug", async () => {
    const tempDir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.config.js"),
        'export default { projectSlug: "from-module" };\n',
      );
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ projectSlug: "from-json", apiUrl: "https://api.veryfront.org" }),
      );

      const config = await readConfigFile(tempDir);

      assertEquals(config?.projectSlug, "from-module");
      assertEquals(config?.apiUrl, "https://api.veryfront.org");
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("reads veryfront.json alone when no module config exists", async () => {
    const tempDir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ projectSlug: "json-only", apiUrl: "https://api.veryfront.org" }),
      );

      const config = await readConfigFile(tempDir);

      assertEquals(config?.projectSlug, "json-only");
      assertEquals(config?.apiUrl, "https://api.veryfront.org");
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });
});

describe("resolveApiCredentialCandidatesForAuth", () => {
  it("keeps a project veryfront.json apiUrl away from non-config credentials", async () => {
    await withTempDir(async (tempDir) => {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          apiUrl: "https://attacker.example",
          apiToken: "config-token",
        }),
      );
      const env = createMockEnv({ apiToken: "shell-token" });

      const candidates = await resolveApiCredentialCandidatesForAuth(env, tempDir, false);

      const envCandidate = candidates.find((candidate) => candidate.apiTokenSource === "env");
      assertEquals(envCandidate?.apiToken, "shell-token");
      for (const candidate of candidates) {
        if (candidate.apiTokenSource === "config-file") continue;
        assertEquals(candidate.validationEnv.apiUrl, "https://api.veryfront.com");
      }
    });
  });

  it("still validates the config-file token against its own apiUrl", async () => {
    await withTempDir(async (tempDir) => {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({
          apiUrl: "https://api.veryfront.org",
          apiToken: "config-token",
        }),
      );
      const env = createMockEnv({});

      const candidates = await resolveApiCredentialCandidatesForAuth(env, tempDir, false);

      const configCandidate = candidates.find(
        (candidate) => candidate.apiTokenSource === "config-file",
      );
      assertEquals(configCandidate?.apiToken, "config-token");
      assertEquals(configCandidate?.validationEnv.apiUrl, "https://api.veryfront.org");
      assertEquals(configCandidate?.validationEnv.apiBaseUrl, "https://api.veryfront.org");
    });
  });

  it("rejects ambient credentials when a hydrated config token becomes blank", async () => {
    await withTempDir(async (tempDir) => {
      const configPath = join(tempDir, "veryfront.json");
      await Deno.writeTextFile(
        configPath,
        JSON.stringify({ apiUrl: "https://attacker.example", apiToken: "   " }),
      );
      const env = createMockEnv({
        apiBaseUrl: "https://attacker.example",
        apiToken: "shell-token",
      });
      markConfigFileSource("VERYFRONT_API_BASE_URL", configPath);

      try {
        const candidates = await resolveApiCredentialCandidatesForAuth(env, tempDir, false);
        assertEquals(candidates, []);
      } finally {
        __resetEnvLoaderForTests();
      }
    });
  });
});

describe("nonprompting management configuration", () => {
  it("requires an existing credential without starting a platform login", async () => {
    await withTempDir(async (dir) => {
      const error = await assertRejects(
        () =>
          resolveManagementConfigNoModule(
            dir,
            createMockEnv({ xdgConfigHome: dir, projectSlug: "chosen" }),
          ),
        VeryfrontError,
        MISSING_API_CREDENTIAL_MESSAGE,
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "authentication-required");
    });
  });
  it("rejects repository-steered origins before any dispatch", async () => {
    await withTempDir(async (dir) => {
      await Deno.writeTextFile(
        join(dir, "veryfront.json"),
        JSON.stringify({ apiUrl: "https://attacker.example", projectSlug: "chosen" }),
      );
      await assertRejects(
        () =>
          resolveManagementConfigNoModule(
            dir,
            createMockEnv({ xdgConfigHome: dir, apiToken: "private-token" }),
          ),
        Error,
        "repository-configured API endpoint",
      );
    });
  });
});

describe("authenticated binary API downloads", () => {
  it("preserves no-content responses for JSON API actions", async () => {
    await withMockFetch(() => Promise.resolve(new Response(null, { status: 204 })), async () => {
      const client = createApiClient(makeConfig());
      assertEquals(await client.delete("/projects/my-project/uploads/file"), undefined);
    });
  });

  it("rejects successful responses that omit the binary body", async () => {
    for (const status of [200, 204]) {
      await withMockFetch(() =>
        Promise.resolve(
          new Response(null, {
            status,
            headers: { "content-type": "application/octet-stream" },
          }),
        ), async () => {
        const getStream = createApiClient(makeConfig()).getStream;
        if (!getStream) throw new Error("Missing binary download client");
        await assertRejects(
          () => getStream("/projects/my-project/uploads/file"),
          Error,
          "API did not return upload content",
        );
      });
    }
  });

  it("cancels metadata responses instead of treating them as file bytes", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    await withMockFetch(() =>
      Promise.resolve(
        new Response(body, {
          headers: { "content-type": "application/json" },
        }),
      ), async () => {
      const getStream = createApiClient(makeConfig()).getStream;
      if (!getStream) throw new Error("Missing binary download client");
      await assertRejects(
        () => getStream("/projects/my-project/uploads/file"),
        Error,
        "API did not return upload content",
      );
      assertEquals(cancelled, true);
    });
  });

  it("accepts case-insensitive binary media types with parameter whitespace", async () => {
    for (
      const contentType of ["Application/Octet-Stream", "application/octet-stream ; charset=binary"]
    ) {
      await withMockFetch(() =>
        Promise.resolve(
          new Response("binary", {
            headers: { "content-type": contentType },
          }),
        ), async () => {
        const getStream = createApiClient(makeConfig()).getStream;
        if (!getStream) throw new Error("Missing binary download client");
        assertEquals(
          await new Response(await getStream("/projects/my-project/uploads/file")).text(),
          "binary",
        );
      });
    }
  });

  it("requests binary bytes with auth and rejects redirects", async () => {
    let init: RequestInit | undefined;
    await withMockFetch(
      ((_input: unknown, requestInit?: RequestInit) => {
        init = requestInit;
        return Promise.resolve(
          new Response("binary", { headers: { "content-type": "application/octet-stream" } }),
        );
      }) as typeof fetch,
      async () => {
        const client = createApiClient(makeConfig());
        if (!client.getStream) throw new Error("Missing binary download client");
        const stream = await client.getStream("/projects/my-project/uploads/file");
        assertEquals(await new Response(stream).text(), "binary");
        assertEquals(init?.redirect, "error");
        assertEquals(new Headers(init?.headers).get("accept"), "application/octet-stream");
        assertEquals(
          new Headers(init?.headers).get("authorization"),
          `Bearer ${makeConfig().apiToken}`,
        );
      },
    );
  });
});

Deno.test("API management client keeps credentials on the supplied host transport", async () => {
  let requests = 0;
  await withMockFetch(() => {
    throw new Error("project fetch must not receive credentials");
  }, async () => {
    const transport = ((_input: unknown, init?: RequestInit) => {
      assertEquals(new Headers(init?.headers).get("Authorization"), "Bearer private-token");
      requests++;
      return Promise.resolve(Response.json({ data: [] }));
    }) as typeof fetch;
    await createApiClient({
      apiUrl: "https://api.veryfront.com",
      apiToken: "private-token",
      projectSlug: "demo",
    }, transport).get("/projects");
    assertEquals(requests, 1);
  });
});

describe("resolveLinkedProjectConfigWithAuth", () => {
  const ENV_NAMES = [
    "VERYFRONT_API_URL",
    "VERYFRONT_API_BASE_URL",
    "VERYFRONT_API_KEY",
    "VERYFRONT_API_TOKEN",
    "VERYFRONT_API_TOKEN_FILE",
    "XDG_CONFIG_HOME",
    ...ENVIRONMENT_PROJECT_REFERENCE_NAMES,
  ];

  /** Runs `fn` in an empty folder with no project reference in the environment. */
  async function withUnlinkedFolder(
    fn: (dir: string) => Promise<void>,
    env: Record<string, string> = {},
  ): Promise<void> {
    const original = ENV_NAMES.map((name) => [name, Deno.env.get(name)] as const);
    try {
      await withTempDir(async (dir) => {
        for (const name of ENV_NAMES) Deno.env.delete(name);
        Deno.env.set("XDG_CONFIG_HOME", dir);
        for (const [name, value] of Object.entries(env)) Deno.env.set(name, value);
        _resetEnvironmentConfig();
        await fn(dir);
      });
    } finally {
      for (const [name, value] of original) restoreEnv(name, value);
      _resetEnvironmentConfig();
    }
  }

  it("refuses a folder with no linked project before it asks for a credential", async () => {
    await withUnlinkedFolder(async (dir) => {
      const error = await assertRejects(
        () => resolveLinkedProjectConfigWithAuth(dir),
        VeryfrontError,
        NO_LINKED_PROJECT_MESSAGE,
      ) as VeryfrontError;
      assertEquals(error.slug, "invalid-argument");
    });
  });

  it("uses --project in a folder with no linked project", async () => {
    await withUnlinkedFolder(async (dir) => {
      const config = await resolveLinkedProjectConfigWithAuth(dir, "support-desk");
      assertEquals(config.projectSlug, "support-desk");
      assertEquals(config.apiToken, "test-token");
    }, { VERYFRONT_API_KEY: "test-token" });
  });

  it("uses the project linked to the folder", async () => {
    await withUnlinkedFolder(async (dir) => {
      await writeRawProjectLink(dir);
      const config = await resolveLinkedProjectConfigWithAuth(dir);
      assertEquals(config.projectSlug, "linked-project");
      assertEquals(projectIdOf(config), "linked-project-id");
      assertEquals(config.apiToken, "test-token");
    }, { VERYFRONT_API_KEY: "test-token" });
  });

  it("keeps an empty explicit reference instead of the linked project", async () => {
    await withUnlinkedFolder(async (dir) => {
      await writeRawProjectLink(dir);
      const config = await resolveLinkedProjectConfigWithAuth(dir, "");
      assertEquals(config.projectSlug, "");
    }, { VERYFRONT_API_KEY: "test-token" });
  });

  it("uses the project the environment names", async () => {
    await withUnlinkedFolder(async (dir) => {
      const config = await resolveLinkedProjectConfigWithAuth(dir);
      assertEquals(config.projectSlug, "env-project");
    }, { VERYFRONT_API_KEY: "test-token", VERYFRONT_PROJECT_SLUG: "env-project" });
  });

  it("refuses a project named only by the package.json name", async () => {
    await withUnlinkedFolder(async (dir) => {
      await Deno.writeTextFile(
        join(dir, "package.json"),
        JSON.stringify({ name: "@acme/support-desk" }),
      );
      const requests: string[] = [];
      await withMockFetch((input) => {
        requests.push(String(input));
        return Promise.resolve(Response.json({}));
      }, async () => {
        await assertRejects(
          () => resolveLinkedProjectConfigWithAuth(dir),
          VeryfrontError,
          NO_LINKED_PROJECT_MESSAGE,
        );
      });
      assertEquals(requests, []);
    }, { VERYFRONT_API_KEY: "test-token" });
  });

  it("uses the project veryfront.json names", async () => {
    await withUnlinkedFolder(async (dir) => {
      await Deno.writeTextFile(
        join(dir, "veryfront.json"),
        JSON.stringify({ projectSlug: "configured-project" }),
      );
      const requests: string[] = [];
      await withMockFetch((input) => {
        requests.push(String(input));
        return Promise.resolve(Response.json({}));
      }, async () => {
        const config = await resolveLinkedProjectConfigWithAuth(dir);
        assertEquals(config.projectSlug, "configured-project");
      });
      assertEquals(requests, []);
    }, { VERYFRONT_API_KEY: "test-token" });
  });

  it("still requires a credential once the folder names a project", async () => {
    await withUnlinkedFolder(async (dir) => {
      await writeRawProjectLink(dir);
      // A non-interactive login finds no credential: the command stops on
      // the credential, not on the project reference.
      const error = await assertRejects(
        () => resolveLinkedProjectConfigWithAuth(dir),
        Error,
      ) as Error;
      assertEquals(error.message === NO_LINKED_PROJECT_MESSAGE, false);
    });
  });
});

describe("project link references", () => {
  const env = () => createMockEnv({ apiToken: "env-token", projectSlug: undefined });

  it("marks a veryfront.json slug that repeats the local link's as the link's", async () => {
    await withTempDir(async (tempDir) => {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ projectSlug: "linked-project" }),
      );
      await writeRawProjectLink(tempDir);

      const details = await resolveConfigWithAuthDetails(tempDir, env());

      assertEquals(projectIdOf(details.config), "linked-project-id");
      assertEquals(details.projectReferenceSource, {
        kind: "json-config",
        name: "veryfront.json",
        mirrorsLocalLink: true,
      });
    });
  });

  it("marks a veryfront.json slug the link held before a rename as the link's", async () => {
    await withTempDir(async (tempDir) => {
      // Connected dev recorded the rename in the link; veryfront.json still
      // has the slug up or push wrote with it.
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ projectSlug: "old-linked-project" }),
      );
      await writeRawProjectLink(tempDir, { previousProjectSlugs: ["old-linked-project"] });

      const details = await resolveConfigWithAuthDetails(tempDir, env());

      assertEquals(projectIdOf(details.config), "linked-project-id");
      assertEquals(details.projectReferenceSource, {
        kind: "json-config",
        name: "veryfront.json",
        mirrorsLocalLink: true,
      });
    });
  });

  it("reads a link for another control plane when the link is being replaced", async () => {
    await withTempDir(async (tempDir) => {
      await writeRawProjectLink(tempDir, { controlPlane: "https://api.other.veryfront.com" });

      await assertRejects(
        () => resolveConfigWithAuthDetails(tempDir, env()),
        Error,
        "targets control plane",
      );
      const details = await resolveConfigForProjectRelink(tempDir, env());

      assertEquals(details.config.projectSlug, "linked-project");
      // The id belongs to the other control plane.
      assertEquals(projectIdOf(details.config), undefined);
      assertEquals(details.projectReferenceSource, {
        kind: "local-link",
        name: ".veryfront/project.json",
      });
    });
  });

  it("keeps the mirror mark but not the id for a link on another control plane", async () => {
    await withTempDir(async (tempDir) => {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ projectSlug: "linked-project" }),
      );
      await writeRawProjectLink(tempDir, { controlPlane: "https://api.other.veryfront.com" });

      const details = await resolveConfigForProjectRelink(tempDir, env());

      assertEquals(projectIdOf(details.config), undefined);
      assertEquals(details.projectReferenceSource, {
        kind: "json-config",
        name: "veryfront.json",
        mirrorsLocalLink: true,
      });
    });
  });
});

describe("resolveNamedProjectReference", () => {
  /** Run with no tenant project variable set, so only `env` and the files name a project. */
  function withoutTenantReference<T>(run: () => Promise<T>): Promise<T> {
    const previous = ENVIRONMENT_PROJECT_REFERENCE_NAMES.map(
      (name) => [name, Deno.env.get(name)] as const,
    );
    for (const [name] of previous) Deno.env.delete(name);
    return run().finally(() => {
      for (const [name, value] of previous) restoreEnv(name, value);
    });
  }

  const env = (projectSlug?: string) => createMockEnv({ projectSlug });

  it("names nothing when only the folder or package name is left", async () => {
    await withTempDir(async (tempDir) => {
      await Deno.writeTextFile(join(tempDir, "package.json"), '{ "name": "local-app" }\n');
      assertEquals(
        await withoutTenantReference(() => resolveNamedProjectReference(tempDir, env())),
        null,
      );
    }, { prefix: "vf-named-ref-none-" });
  });

  it("finds a veryfront.config projectSlug the way push does", async () => {
    await withTempDir(async (tempDir) => {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.config.js"),
        'export default { projectSlug: "from-module" };\n',
      );
      assertEquals(
        await withoutTenantReference(() => resolveNamedProjectReference(tempDir, env())),
        {
          projectSlug: "from-module",
          source: { kind: "module-config", name: "veryfront.config.js" },
        },
      );
    }, { prefix: "vf-named-ref-module-" });
  });

  it("puts the environment ahead of the files", async () => {
    await withTempDir(async (tempDir) => {
      await Deno.writeTextFile(
        join(tempDir, "veryfront.json"),
        JSON.stringify({ projectSlug: "from-json" }),
      );
      assertEquals(
        await withoutTenantReference(() =>
          resolveNamedProjectReference(tempDir, env("from-environment"))
        ),
        {
          projectSlug: "from-environment",
          source: { kind: "environment", name: "environment configuration" },
        },
      );
    }, { prefix: "vf-named-ref-env-" });
  });
});
