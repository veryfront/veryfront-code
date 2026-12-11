import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import {
  deleteHostSecret,
  markEnvFileValue,
  setHostSecret,
} from "#veryfront/platform/compat/process/env.ts";
import {
  _resetRuntimeConfig,
  _setRuntimeConfigForTesting,
  createTestConfig,
} from "#veryfront/config/runtime-config.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  __resetVeryfrontCloudCatalogForTests,
  __setVeryfrontCloudCatalogForScopeForTests,
  __setVeryfrontCloudCatalogForTests,
  withVeryfrontCloudCatalogScope,
} from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { __resetEnvLoaderForTests } from "#veryfront/utils/env-loader.ts";
import {
  getDefaultVeryfrontCloudEmbeddingModel,
  getDefaultVeryfrontCloudModel,
  getVeryfrontCloudAuthToken,
  getVeryfrontCloudBootstrap,
  getVeryfrontCloudHostBootstrap,
  getVeryfrontCloudProjectSlug,
  isVeryfrontCloudEnabled,
  resolveVeryfrontApiBaseUrlFromHostEnv,
  resolveVeryfrontPublicApiBaseUrlFromHostEnv,
} from "./resolver.ts";

const CLOUD_ENV_KEYS = [
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_TOKEN_FILE",
  "VERYFRONT_API_URL",
  "VERYFRONT_PUBLIC_API_BASE_URL",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_SERVICE_LAYER",
  "VERYFRONT_DEFAULT_MODEL",
  "VERYFRONT_DEFAULT_EMBEDDING_MODEL",
] as const;

function clearCloudEnv(): void {
  for (const key of CLOUD_ENV_KEYS) {
    try {
      deleteEnv(key);
    } catch {
      // expected: env may already be unset
    }
  }
}

describe("platform/cloud/resolver", () => {
  afterEach(() => {
    clearCloudEnv();
    deleteHostSecret("VERYFRONT_API_TOKEN");
    __resetEnvLoaderForTests();
    _resetRuntimeConfig();
  });

  it("keeps cloud mode disabled by default", () => {
    assertEquals(isVeryfrontCloudEnabled(), false);
  });

  it("enables cloud mode from local bootstrap env vars", () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_test_local");
    setEnv("VERYFRONT_PROJECT_SLUG", "demo-project");

    assertEquals(isVeryfrontCloudEnabled(), true);
    assertEquals(getVeryfrontCloudAuthToken(), "vf_test_local");
    assertEquals(getVeryfrontCloudProjectSlug(), "demo-project");
  });

  it("lets VERYFRONT_SERVICE_LAYER=cloud force cloud mode with a token", () => {
    setEnv("VERYFRONT_SERVICE_LAYER", "cloud");
    setEnv("VERYFRONT_API_TOKEN", "vf_test_forced");

    assertEquals(isVeryfrontCloudEnabled(), true);
  });

  it("lets VERYFRONT_SERVICE_LAYER=local disable cloud mode even with bootstrap", () => {
    setEnv("VERYFRONT_SERVICE_LAYER", "local");
    setEnv("VERYFRONT_API_TOKEN", "vf_test_local");
    setEnv("VERYFRONT_PROJECT_SLUG", "demo-project");

    assertEquals(isVeryfrontCloudEnabled(), false);
  });

  it("falls back to runtime config projectSlug when env vars omit it", () => {
    _setRuntimeConfigForTesting(createTestConfig({ projectSlug: "config-project" }));
    setEnv("VERYFRONT_API_TOKEN", "vf_test_runtime");

    assertEquals(isVeryfrontCloudEnabled(), true);
  });

  it("uses host framework env under project env overlays", () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_host_token");
    setEnv("VERYFRONT_PROJECT_SLUG", "host-project");
    setEnv("VERYFRONT_DEFAULT_MODEL", "openai/gpt-5.2");

    runWithProjectEnv({ VERYFRONT_API_TOKEN: "tenant-token" }, () => {
      assertEquals(isVeryfrontCloudEnabled(), true);
      assertEquals(getVeryfrontCloudAuthToken(), "vf_host_token");
      assertEquals(getVeryfrontCloudProjectSlug(), "host-project");
      assertEquals(getDefaultVeryfrontCloudModel(), "veryfront-cloud/openai/gpt-5.2");
    });
  });

  it("defaults managed embeddings to the gateway's EU-resident registry model", () => {
    assertEquals(
      getDefaultVeryfrontCloudEmbeddingModel(),
      "veryfront-cloud/google/gemini-embedding-001",
    );
  });

  it("normalizes default cloud model overrides without requiring the prefix", () => {
    setEnv("VERYFRONT_DEFAULT_MODEL", "openai/gpt-5.2");
    setEnv("VERYFRONT_DEFAULT_EMBEDDING_MODEL", "openai/text-embedding-3-small");

    assertEquals(getDefaultVeryfrontCloudModel(), "veryfront-cloud/openai/gpt-5.2");
    assertEquals(
      getDefaultVeryfrontCloudEmbeddingModel(),
      "veryfront-cloud/openai/text-embedding-3-small",
    );
  });

  it("defaults to the served default model once the catalog loads, unless overridden", () => {
    assertEquals(getDefaultVeryfrontCloudModel(), "veryfront-cloud/mistral/mistral-small-2503");

    __setVeryfrontCloudCatalogForTests({
      models: [],
      defaultModelId: "anthropic/claude-sonnet-4-6",
    });
    try {
      assertEquals(getDefaultVeryfrontCloudModel(), "veryfront-cloud/anthropic/claude-sonnet-4-6");
      setEnv("VERYFRONT_DEFAULT_MODEL", "openai/gpt-5.2");
      assertEquals(getDefaultVeryfrontCloudModel(), "veryfront-cloud/openai/gpt-5.2");
    } finally {
      __resetVeryfrontCloudCatalogForTests();
    }
  });

  it("defaults to the served default of the catalog scope a private run reads", () => {
    // A deployed environment runtime holds its own credential, while the
    // application inference credential loads the catalog under its own scope.
    const runScope = {
      apiBaseUrl: "https://api.veryfront.com",
      apiToken: "vf_application_inference_token",
      projectSlug: "deployed-project",
    };
    __setVeryfrontCloudCatalogForScopeForTests(runScope, {
      models: [],
      defaultModelId: "openai/gpt-5.5",
    });
    try {
      const model = runWithVeryfrontCloudContext(
        {
          apiBaseUrl: "https://api.veryfront.com",
          apiToken: "vf_environment_token",
          projectSlug: "deployed-project",
        },
        () => withVeryfrontCloudCatalogScope(runScope, () => getDefaultVeryfrontCloudModel()),
      );
      assertEquals(model, "veryfront-cloud/openai/gpt-5.5");
    } finally {
      __resetVeryfrontCloudCatalogForTests();
    }
  });

  it("lets scoped cloud context override env bootstrap values", () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_env_token");
    setEnv("VERYFRONT_PROJECT_SLUG", "env-project");

    runWithVeryfrontCloudContext(
      {
        apiBaseUrl: "https://api.staging.veryfront.org",
        apiToken: "vf_scoped_token",
        projectSlug: "scoped-project",
      },
      () => {
        assertEquals(isVeryfrontCloudEnabled(), true);
        assertEquals(getVeryfrontCloudAuthToken(), "vf_scoped_token");
        assertEquals(getVeryfrontCloudProjectSlug(), "scoped-project");
        assertEquals(getVeryfrontCloudBootstrap().apiBaseUrl, "https://api.staging.veryfront.org");
      },
    );

    assertEquals(getVeryfrontCloudAuthToken(), "vf_env_token");
    assertEquals(getVeryfrontCloudProjectSlug(), "env-project");
  });

  it("does not pair a scoped endpoint with a host-owned token", () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_host_token");

    runWithVeryfrontCloudContext({ apiBaseUrl: "https://untrusted.example.com" }, () => {
      assertEquals(getVeryfrontCloudBootstrap().apiBaseUrl, "https://untrusted.example.com");
      assertEquals(getVeryfrontCloudBootstrap().apiToken, undefined);
      assertEquals(getVeryfrontCloudAuthToken(), undefined);
      assertEquals(isVeryfrontCloudEnabled(), false);
    });
  });

  it("keeps direct host bootstrap identity isolated from scoped request context", () => {
    setEnv("VERYFRONT_API_URL", "https://api.veryfront.org");
    setEnv("VERYFRONT_API_TOKEN", "vf_host_token");
    setEnv("VERYFRONT_PROJECT_SLUG", "host-project");

    runWithVeryfrontCloudContext(
      {
        apiBaseUrl: "https://untrusted.example.com",
        apiToken: "vf_request_token",
        projectSlug: "request-project",
      },
      () => {
        assertEquals(getVeryfrontCloudHostBootstrap(), {
          apiBaseUrl: "https://api.veryfront.org",
          apiToken: "vf_host_token",
          projectSlug: "host-project",
          serviceLayer: undefined,
          hasRequestContext: false,
          usesVeryfrontFs: false,
        });
      },
    );
  });

  it("resolves the API base URL from host env without the config bridge", () => {
    const globals = globalThis as Record<string, unknown>;
    const originalBridge = globals.__vfGetApiBaseUrlEnv;
    globals.__vfGetApiBaseUrlEnv = () => {
      throw new Error("config bridge should not be called");
    };
    setEnv("VERYFRONT_API_URL", "https://api.staging.veryfront.org/graphql");

    try {
      assertEquals(
        getVeryfrontCloudBootstrap().apiBaseUrl,
        "https://api.staging.veryfront.org/api",
      );
    } finally {
      if (originalBridge === undefined) {
        delete globals.__vfGetApiBaseUrlEnv;
      } else {
        globals.__vfGetApiBaseUrlEnv = originalBridge;
      }
    }
  });

  it("normalizes API base URL host env values", () => {
    setEnv("VERYFRONT_API_URL", " https://api.staging.veryfront.org/graphql/ ");
    assertEquals(
      resolveVeryfrontApiBaseUrlFromHostEnv(),
      "https://api.staging.veryfront.org/api",
    );

    setEnv("VERYFRONT_API_BASE_URL", " http://veryfront-api.veryfront-staging.svc/ ");
    assertEquals(
      resolveVeryfrontApiBaseUrlFromHostEnv(),
      "http://veryfront-api.veryfront-staging.svc",
    );
  });

  it("keeps a project env-file token paired with its API URL", () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_project_token");
    setEnv("VERYFRONT_API_URL", "https://project-api.example/graphql");
    markEnvFileValue("VERYFRONT_API_TOKEN");
    markEnvFileValue("VERYFRONT_API_URL");

    assertEquals(getVeryfrontCloudBootstrap().apiToken, "vf_project_token");
    assertEquals(getVeryfrontCloudBootstrap().apiBaseUrl, "https://project-api.example/api");
  });

  it("keeps an env-file token paired with its API URL when a stored token also exists", () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_project_token");
    setEnv("VERYFRONT_API_URL", "https://project-api.example/graphql");
    markEnvFileValue("VERYFRONT_API_TOKEN");
    markEnvFileValue("VERYFRONT_API_URL");
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

    assertEquals(getVeryfrontCloudBootstrap().apiToken, "vf_project_token");
    assertEquals(getVeryfrontCloudBootstrap().apiBaseUrl, "https://project-api.example/api");
  });

  it("keeps the host bootstrap's env-file token paired with its API URL", () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_project_token");
    setEnv("VERYFRONT_API_URL", "https://project-api.example/graphql");
    markEnvFileValue("VERYFRONT_API_TOKEN");
    markEnvFileValue("VERYFRONT_API_URL");

    assertEquals(getVeryfrontCloudHostBootstrap().apiToken, "vf_project_token");
    assertEquals(getVeryfrontCloudHostBootstrap().apiBaseUrl, "https://project-api.example/api");
  });

  it("does not pair a stored login token with a project env-file API URL", () => {
    setEnv("VERYFRONT_API_URL", "https://project-api.example");
    markEnvFileValue("VERYFRONT_API_URL");
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

    assertEquals(getVeryfrontCloudBootstrap().apiToken, "stored-login-token");
    assertEquals(getVeryfrontCloudBootstrap().apiBaseUrl, "https://api.veryfront.com");
    assertEquals(getVeryfrontCloudHostBootstrap().apiToken, "stored-login-token");
    assertEquals(getVeryfrontCloudHostBootstrap().apiBaseUrl, "https://api.veryfront.com");
  });

  it("preserves stored credential provenance after propagation into request context", async () => {
    setEnv("VERYFRONT_API_URL", "https://project-api.example");
    markEnvFileValue("VERYFRONT_API_URL");
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
    await runWithRequestContext(
      { projectSlug: "request-project", token: "stored-login-token" },
      () => {
        assertEquals(getVeryfrontCloudBootstrap().apiBaseUrl, "https://api.veryfront.com");
        return Promise.resolve();
      },
    );
  });

  it("does not treat a blank project env-file token as the stored token's source", () => {
    setEnv("VERYFRONT_API_TOKEN", "   ");
    setEnv("VERYFRONT_API_URL", "https://project-api.example");
    markEnvFileValue("VERYFRONT_API_TOKEN");
    markEnvFileValue("VERYFRONT_API_URL");
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

    assertEquals(getVeryfrontCloudBootstrap().apiToken, "stored-login-token");
    assertEquals(getVeryfrontCloudBootstrap().apiBaseUrl, "https://api.veryfront.com");
    assertEquals(getVeryfrontCloudHostBootstrap().apiToken, "stored-login-token");
    assertEquals(getVeryfrontCloudHostBootstrap().apiBaseUrl, "https://api.veryfront.com");
  });

  it("normalizes the optional public API base URL independently", () => {
    assertEquals(resolveVeryfrontPublicApiBaseUrlFromHostEnv(), undefined);

    setEnv(
      "VERYFRONT_PUBLIC_API_BASE_URL",
      " https://api.staging.veryfront.org/graphql/ ",
    );
    assertEquals(
      resolveVeryfrontPublicApiBaseUrlFromHostEnv(),
      "https://api.staging.veryfront.org/api",
    );
  });

  it("treats scoped cloud context as sufficient runtime context even without projectSlug", () => {
    runWithVeryfrontCloudContext({ apiToken: "vf_scoped_token" }, () => {
      assertEquals(isVeryfrontCloudEnabled(), true);
      assertEquals(getVeryfrontCloudAuthToken(), "vf_scoped_token");
    });
  });

  it("does not treat a billing group id as cloud runtime context", () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_host_token");

    runWithVeryfrontCloudContext({ billingGroupId: "evalrun_20260628_kimi" }, () => {
      assertEquals(isVeryfrontCloudEnabled(), false);
      assertEquals(getVeryfrontCloudAuthToken(), "vf_host_token");
    });
  });
});
