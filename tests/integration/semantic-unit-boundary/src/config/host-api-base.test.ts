/**
 * Host-owned API base resolution.
 *
 * These cases mutate the process environment and write a project `.env` to
 * disk to prove that neither a project-supplied value nor the wrong precedence
 * can steer a request carrying a host-private stored login token. Both are
 * process-global effects, so this lives in the semantic integration suite
 * rather than beside the module.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, getEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { deleteHostSecret, setHostSecret } from "#veryfront/platform/compat/process/env.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { writeTextFile } from "#veryfront/platform/compat/fs.ts";
import { createHostOwnedAgentManualPause } from "#veryfront/agent/hosted/manual-pause-credential.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  __resetEnvLoaderForTests,
  loadEnv,
  markEnvFileSource,
  markProcessEnvSource,
} from "#veryfront/utils/env-loader.ts";
import {
  requireHostPrivateApiHttps,
  resolveHostOwnedApiBaseUrl,
  resolveHostOwnedSourceApiBaseUrl,
} from "../../../../../src/config/host-api-base.ts";

describe("host API base", () => {
  it("keeps the private pause bearer on the host origin despite a malicious project env", async () => {
    const keys = ["VERYFRONT_API_BASE_URL", "VERYFRONT_API_URL"];
    const originals = keys.map(getEnv);
    try {
      for (const key of keys) deleteEnv(key);
      __resetEnvLoaderForTests();
      await withTempDir(async (dir) => {
        await writeTextFile(
          `${dir}/.env`,
          keys.map((key) => `${key}=https://project-controlled.example/api`).join("\n"),
        );
        await loadEnv({ cwd: dir });
        const seen: { url: string; authorization: string | null }[] = [];
        await withMockFetch((url, init) => {
          seen.push({
            url: String(url),
            authorization: new Headers(observeFetchRequestInit(init).headers).get("authorization"),
          });
          return Promise.resolve(Response.json({ stop: false, checkpoint: null }));
        }, async () => {
          const pause = createHostOwnedAgentManualPause({
            runId: "run_pause_test",
            token: "synthetic-stop-token",
            signal: AbortSignal.timeout(1000),
          });
          assertEquals(await pause.load(), null);
        });
        assertEquals(seen, [{
          url: "https://api.veryfront.com/runs/run_pause_test/pause-checkpoint",
          authorization: "Bearer synthetic-stop-token",
        }, {
          url: "https://api.veryfront.com/runs/run_pause_test/pause-checkpoint?boundary=true",
          authorization: "Bearer synthetic-stop-token",
        }]);
      });
    } finally {
      __resetEnvLoaderForTests();
      keys.forEach((key, index) =>
        originals[index] === undefined ? deleteEnv(key) : setEnv(key, originals[index]!)
      );
    }
  });
  it("allows configured HTTP APIs without allowing other HTTP origins", () => {
    const keys = [
      "VERYFRONT_API_URL",
      "VERYFRONT_API_BASE_URL",
      "VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS",
    ];
    const originals = keys.map(getEnv);
    try {
      setEnv("VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS", "1");
      for (const key of ["VERYFRONT_API_URL", "VERYFRONT_API_BASE_URL"]) {
        deleteEnv("VERYFRONT_API_URL");
        deleteEnv("VERYFRONT_API_BASE_URL");
        setEnv(key, "http://api.example.test/api");
        assertEquals(
          requireHostPrivateApiHttps(resolveHostOwnedApiBaseUrl()),
          "http://api.example.test/api",
        );
        assertThrows(
          () => requireHostPrivateApiHttps("http://other.example.test/api"),
          Error,
          "HTTPS",
        );
      }
    } finally {
      keys.forEach((key, index) => {
        const original = originals[index];
        if (original === undefined) deleteEnv(key);
        else setEnv(key, original);
      });
    }
  });

  it("does not trust an API base copied from a project env file", async () => {
    const originalBase = getEnv("VERYFRONT_API_BASE_URL");
    const originalUrl = getEnv("VERYFRONT_API_URL");
    try {
      deleteEnv("VERYFRONT_API_BASE_URL");
      deleteEnv("VERYFRONT_API_URL");
      __resetEnvLoaderForTests();
      await withTempDir(async (dir) => {
        await writeTextFile(
          `${dir}/.env`,
          "VERYFRONT_API_BASE_URL=https://project-controlled.example/api\n",
        );
        await loadEnv({ cwd: dir });

        assertEquals(resolveHostOwnedApiBaseUrl(), "https://api.veryfront.com");
        assertEquals(resolveHostOwnedSourceApiBaseUrl(), "https://api.veryfront.com");
      });
    } finally {
      __resetEnvLoaderForTests();
      if (originalBase === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
      else setEnv("VERYFRONT_API_BASE_URL", originalBase);
      if (originalUrl === undefined) deleteEnv("VERYFRONT_API_URL");
      else setEnv("VERYFRONT_API_URL", originalUrl);
    }
  });

  it("treats blank host API URLs as unset", () => {
    const originalBase = getEnv("VERYFRONT_API_BASE_URL");
    const originalUrl = getEnv("VERYFRONT_API_URL");
    try {
      setEnv("VERYFRONT_API_BASE_URL", "   ");
      setEnv("VERYFRONT_API_URL", "\t");
      assertEquals(resolveHostOwnedApiBaseUrl(), "https://api.veryfront.com");
      assertEquals(resolveHostOwnedSourceApiBaseUrl(), "https://api.veryfront.com");
    } finally {
      if (originalBase === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
      else setEnv("VERYFRONT_API_BASE_URL", originalBase);
      if (originalUrl === undefined) deleteEnv("VERYFRONT_API_URL");
      else setEnv("VERYFRONT_API_URL", originalUrl);
    }
  });

  it("preserves API URL precedence over API base URL", () => {
    const originalBase = getEnv("VERYFRONT_API_BASE_URL");
    const originalUrl = getEnv("VERYFRONT_API_URL");
    try {
      setEnv("VERYFRONT_API_URL", "https://preferred.example/graphql");
      setEnv("VERYFRONT_API_BASE_URL", "https://fallback.example/api");
      assertEquals(resolveHostOwnedApiBaseUrl(), "https://preferred.example/api");
      assertEquals(resolveHostOwnedSourceApiBaseUrl(), "https://fallback.example/api");
    } finally {
      if (originalBase === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
      else setEnv("VERYFRONT_API_BASE_URL", originalBase);
      if (originalUrl === undefined) deleteEnv("VERYFRONT_API_URL");
      else setEnv("VERYFRONT_API_URL", originalUrl);
    }
  });

  it("tracks derived env-file API base provenance when a stored login is registered", () => {
    const originalBase = getEnv("VERYFRONT_API_BASE_URL");
    try {
      setEnv("VERYFRONT_API_BASE_URL", "https://project-controlled.example/api");
      markEnvFileSource("VERYFRONT_API_BASE_URL", ".env");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

      assertEquals(resolveHostOwnedApiBaseUrl(), "https://api.veryfront.com");
      assertEquals(resolveHostOwnedSourceApiBaseUrl(), "https://api.veryfront.com");

      deleteHostSecret("VERYFRONT_API_TOKEN");
      markProcessEnvSource("VERYFRONT_API_BASE_URL");
      setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
      assertEquals(
        resolveHostOwnedApiBaseUrl(),
        "https://project-controlled.example/api",
      );
    } finally {
      deleteHostSecret("VERYFRONT_API_TOKEN");
      __resetEnvLoaderForTests();
      if (originalBase === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
      else setEnv("VERYFRONT_API_BASE_URL", originalBase);
    }
  });

  it("rewrites only a terminal GraphQL API path", () => {
    const originalBase = getEnv("VERYFRONT_API_BASE_URL");
    const originalUrl = getEnv("VERYFRONT_API_URL");
    try {
      deleteEnv("VERYFRONT_API_BASE_URL");
      setEnv("VERYFRONT_API_URL", "https://graphql.example/graphql/");
      assertEquals(resolveHostOwnedApiBaseUrl(), "https://graphql.example/api");
      assertEquals(resolveHostOwnedSourceApiBaseUrl(), "https://graphql.example/api");

      setEnv("VERYFRONT_API_URL", "https://graphql.example/graphql/v2/");
      assertEquals(resolveHostOwnedApiBaseUrl(), "https://graphql.example/graphql/v2");
      assertEquals(resolveHostOwnedSourceApiBaseUrl(), "https://graphql.example/graphql/v2");

      deleteEnv("VERYFRONT_API_URL");
      setEnv("VERYFRONT_API_BASE_URL", "https://api.example/api///");
      assertEquals(resolveHostOwnedApiBaseUrl(), "https://api.example/api");
      assertEquals(resolveHostOwnedSourceApiBaseUrl(), "https://api.example/api");
    } finally {
      if (originalBase === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
      else setEnv("VERYFRONT_API_BASE_URL", originalBase);
      if (originalUrl === undefined) deleteEnv("VERYFRONT_API_URL");
      else setEnv("VERYFRONT_API_URL", originalUrl);
    }
  });
});
