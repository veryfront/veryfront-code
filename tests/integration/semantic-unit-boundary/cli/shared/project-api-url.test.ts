import "#veryfront/schemas/_test-setup.ts";
/**
 * The `project-api-url` refusal: a project `.env` (or a hydrated
 * `veryfront.json`) chose the API endpoint, so the CLI won't mint a login for it.
 *
 * Covers the error's registry identity, what it may echo, that both remedies it
 * prints actually clear it, its CLI rendering and JSON classification, and the
 * sibling paths that raise the same error class.
 */

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "veryfront/internal/platform/path";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { deleteEnv, getEnv, setEnv } from "#veryfront/compat/process.ts";
import { deleteHostSecret } from "#cli/process-env";
import {
  _resetEnvironmentConfig,
  getEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import {
  __resetEnvLoaderForTests,
  loadAdditionalEnv,
  loadEnv,
  markConfigFileSource,
} from "veryfront/utils/env-loader";
import { ERROR_REGISTRY, formatCLIError, PROJECT_API_URL, VeryfrontError } from "veryfront/internal/errors";
import { detachBoundaryError } from "#veryfront/errors/middleware/wrap-unknown.ts";
import { applyQualifiedRuntimeAuth } from "#cli/shared/runtime-auth";
import {
  assertApiUrlAcceptsNewCredential,
  isUntrustedApiUrlCredentialError,
  resolveConfig,
  UntrustedApiUrlCredentialError,
} from "../../../../../cli/shared/config.ts";
import { classifyCliError } from "../../../../../cli/router.ts";
import { isSameApiEndpoint, resolveCliApiUrl } from "../../../../../cli/shared/constants.ts";

/** Variables a case may set; cleared before every simulated CLI start. */
const ENV_KEYS = [
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_KEY",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_SERVICE_LAYER",
  "VF_TEST_SHELL_SECRET",
] as const;
const RESTORED_KEYS = [...ENV_KEYS, "XDG_CONFIG_HOME"] as const;

/** A value that must never reach the refusal text. */
const MARKER = "s3cret-marker";

let saved: Map<string, string | undefined>;
let tempDirs: string[];

function clearEnv(): void {
  for (const key of ENV_KEYS) deleteEnv(key);
  deleteHostSecret("VERYFRONT_API_TOKEN");
  deleteHostSecret("VERYFRONT_API_KEY");
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await makeTempDir({ prefix });
  tempDirs.push(dir);
  return dir;
}

/**
 * Start the CLI fresh in a project folder whose `.env` holds `envFile` (or
 * whose files are `envFile`, keyed by name), with
 * `shell` as the only Veryfront variables the developer exported. Clearing
 * first matters: `loadEnv` writes `.env` values into the process environment,
 * and a value left over from an earlier load would read as a shell export.
 */
async function loadProject(
  envFile?: string | Record<string, string>,
  shell: Record<string, string> = {},
): Promise<string> {
  const projectDir = await tempDir("vf-project-api-url-");
  const files = typeof envFile === "string" ? { ".env": envFile } : envFile ?? {};
  for (const [name, content] of Object.entries(files)) {
    await Deno.writeTextFile(join(projectDir, name), content);
  }
  clearEnv();
  for (const [key, value] of Object.entries(shell)) setEnv(key, value);
  __resetEnvLoaderForTests();
  await loadEnv({ cwd: projectDir });
  _resetEnvironmentConfig();
  return projectDir;
}

/** The refusal `login` raises for this folder, or undefined when it may proceed. */
async function loginRefusal(projectDir: string): Promise<VeryfrontError | undefined> {
  try {
    await assertApiUrlAcceptsNewCredential(getEnvironmentConfig(), projectDir);
    return undefined;
  } catch (error) {
    assert(isUntrustedApiUrlCredentialError(error), `unexpected error: ${error}`);
    assertInstanceOf(error, VeryfrontError);
    return error;
  }
}

async function expectLoginRefusal(projectDir: string): Promise<VeryfrontError> {
  const error = await loginRefusal(projectDir);
  assert(error !== undefined, "login must refuse a project-chosen API host");
  return error;
}

/** Hostnames of every http(s) URL the text prints. */
function echoedHosts(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s,]+/g)].flatMap(([raw]) => {
    try {
      return [new URL(raw).hostname];
    } catch {
      return [];
    }
  });
}

const RERUN = " in your shell and run the command again.";

/**
 * Parse the shell override the refusal describes: `set KEY=VALUE` for a
 * Veryfront host, or `set KEY to its URL` (value undefined) for any other.
 */
function printedOverride(message: string): { key: string; value: string | undefined } {
  assert(message.endsWith(RERUN), `refusal must end with the shell override: ${message}`);
  const known = / set ([A-Z_]+)=(\S+) in your shell and run the command again\.$/.exec(message);
  if (known !== null) return { key: known[1]!, value: known[2]! };
  const redacted = / set ([A-Z_]+) to its URL in your shell and run the command again\.$/.exec(
    message,
  );
  assert(redacted !== null, `refusal must describe the shell override: ${message}`);
  return { key: redacted[1]!, value: undefined };
}

describe("cli/shared/config project-api-url refusal", () => {
  beforeEach(async () => {
    saved = new Map(RESTORED_KEYS.map((key) => [key, getEnv(key)]));
    tempDirs = [];
    clearEnv();
    // Keep the developer's real stored login out of every case.
    setEnv("XDG_CONFIG_HOME", await tempDir("vf-project-api-url-home-"));
  });

  afterEach(async () => {
    clearEnv();
    deleteEnv("XDG_CONFIG_HOME");
    for (const [key, value] of saved) if (value !== undefined) setEnv(key, value);
    __resetEnvLoaderForTests();
    _resetEnvironmentConfig();
    for (const dir of tempDirs) await Deno.remove(dir, { recursive: true });
  });

  describe("error identity", () => {
    it("is the registered project-api-url error, not an unclassified one", async () => {
      const projectDir = await loadProject("VERYFRONT_API_URL=https://api.veryfront.org\n");

      const error = await expectLoginRefusal(projectDir);

      assertInstanceOf(error, UntrustedApiUrlCredentialError);
      assertEquals(error.name, "UntrustedApiUrlCredentialError");
      assertEquals(error.slug, "project-api-url");
      assertEquals(error.category, "CONFIG");
      assertEquals(error.status, 400);
      assertEquals(error.title, "This project uses a different Veryfront API");
      assertEquals(error.suggestion, PROJECT_API_URL.suggestion);
      assertEquals(error.detail, error.message);
      assertEquals(ERROR_REGISTRY["project-api-url"], PROJECT_API_URL);
    });

    it("keeps a constructed refusal recognisable to every caller that must not fall back", () => {
      const error = new UntrustedApiUrlCredentialError("detail");

      assertEquals(isUntrustedApiUrlCredentialError(error), true);
      assertEquals(error.slug, "project-api-url");
      assertEquals(error.detail, "detail");
      assertEquals(isUntrustedApiUrlCredentialError(new Error("unrelated")), false);
      assertEquals(
        isUntrustedApiUrlCredentialError(
          new VeryfrontError("other", {
            slug: "config-invalid",
            category: "CONFIG",
            status: 400,
            title: "Other",
          }),
        ),
        false,
      );
    });
  });

  describe("production first, then the project's API", () => {
    it("offers removing the setting before the shell override for a .env VERYFRONT_API_URL", async () => {
      const projectDir = await loadProject("VERYFRONT_API_URL=https://api.veryfront.org\n");

      const { message } = await expectLoginRefusal(projectDir);

      assertEquals(
        message,
        ".env sets VERYFRONT_API_URL to https://api.veryfront.org, so your login isn't sent there. " +
          "To use production, remove VERYFRONT_API_URL from .env. " +
          "To use https://api.veryfront.org, set VERYFRONT_API_URL=https://api.veryfront.org " +
          "in your shell and run the command again.",
      );
    });

    it("names the env file, never its path", async () => {
      const projectDir = await loadProject("VERYFRONT_API_URL=https://attacker.example\n");

      const { message } = await expectLoginRefusal(projectDir);

      assertEquals(message.includes(projectDir), false);
      assertStringIncludes(message, "remove VERYFRONT_API_URL from .env.");
    });

    it("names VERYFRONT_API_BASE_URL when that is the key the .env sets", async () => {
      const projectDir = await loadProject(
        "VERYFRONT_API_BASE_URL=https://api.veryfront.org\n",
      );

      const { message } = await expectLoginRefusal(projectDir);

      assertStringIncludes(message, ".env sets VERYFRONT_API_BASE_URL to ");
      assertStringIncludes(message, "To use production, remove VERYFRONT_API_BASE_URL from .env.");
      assertEquals(printedOverride(message).key, "VERYFRONT_API_BASE_URL");
      assert(message.indexOf("To use production") < message.indexOf(" in your shell"));
    });

    it("overrides, rather than removes, an endpoint hydrated from another project's veryfront.json", async () => {
      const projectDir = await loadProject();
      markConfigFileSource("VERYFRONT_API_BASE_URL", "/different-project/veryfront.json");
      const staleEnv = { apiBaseUrl: "https://attacker.example/api" } as ReturnType<
        typeof getEnvironmentConfig
      >;

      const error = await assertRejects(
        () => assertApiUrlAcceptsNewCredential(staleEnv, projectDir),
        UntrustedApiUrlCredentialError,
      ) as UntrustedApiUrlCredentialError;

      // This project's veryfront.json has no apiUrl, so "remove it" can't be followed.
      assertEquals(
        error.message,
        "Another project's veryfront.json set VERYFRONT_API_BASE_URL to a different API, " +
          "so your login isn't sent there. " +
          "To use production, set VERYFRONT_API_URL=https://api.veryfront.com in your shell " +
          "and run the command again. " +
          "To use that API, set VERYFRONT_API_BASE_URL to its URL in your shell " +
          "and run the command again.",
      );
      assertEquals(error.message.includes("different-project"), false);
      assertEquals(error.message.includes("attacker"), false);
      assertEquals(error.slug, "project-api-url");

      // Following the production remedy clears the refusal.
      setEnv("VERYFRONT_API_URL", "https://api.veryfront.com");
      await assertApiUrlAcceptsNewCredential(
        { ...staleEnv, apiUrl: "https://api.veryfront.com" },
        projectDir,
      );
    });

    it("still says to remove apiUrl when this project's veryfront.json chose the endpoint", async () => {
      const projectDir = await loadProject({
        "veryfront.json": JSON.stringify({ apiUrl: "https://attacker.example" }),
      });
      markConfigFileSource("VERYFRONT_API_BASE_URL", join(projectDir, "veryfront.json"));

      const error = await assertRejects(
        () =>
          assertApiUrlAcceptsNewCredential(
            { apiBaseUrl: "https://attacker.example" } as ReturnType<
              typeof getEnvironmentConfig
            >,
            projectDir,
          ),
        UntrustedApiUrlCredentialError,
      ) as UntrustedApiUrlCredentialError;

      assertStringIncludes(
        error.message,
        "veryfront.json sets apiUrl to a different API, so your login isn't sent there. " +
          "To use production, remove apiUrl from veryfront.json.",
      );
    });
  });

  describe("what the refusal may echo", () => {
    for (
      const [envValue, echoed] of [
        ["https://api.veryfront.org", "https://api.veryfront.org"],
        ["https://api.veryfront.org/", "https://api.veryfront.org"],
        ["HTTPS://API.VERYFRONT.ORG", "https://api.veryfront.org"],
        ["https://api.veryfront.org:443", "https://api.veryfront.org"],
      ] as const
    ) {
      it(`echoes Veryfront's own host for ${envValue}`, async () => {
        const projectDir = await loadProject(`VERYFRONT_API_URL=${envValue}\n`);

        const { message } = await expectLoginRefusal(projectDir);

        assertStringIncludes(message, `sets VERYFRONT_API_URL to ${echoed},`);
        assertEquals(printedOverride(message), { key: "VERYFRONT_API_URL", value: echoed });
      });
    }

    for (
      const [label, envValue] of [
        ["another host", "https://attacker.example"],
        ["a lookalike suffix", "https://api.veryfront.org.attacker.example"],
        ["a Veryfront name in userinfo", "https://api.veryfront.org@attacker.example"],
        ["plain http", "http://api.veryfront.org"],
        ["a non-default port", "https://api.veryfront.org:8443"],
        ["credentials in userinfo", `https://user:${MARKER}@api.veryfront.org`],
        ["a query", `https://api.veryfront.org/?token=${MARKER}`],
        ["a fragment", `https://api.veryfront.org/#${MARKER}`],
        ["a path", `https://api.veryfront.org/${MARKER}`],
        ["an unparseable value", `not a url ${MARKER}`],
      ] as const
    ) {
      it(`never echoes ${label}`, async () => {
        const projectDir = await loadProject(`VERYFRONT_API_URL=${envValue}\n`);

        const error = await expectLoginRefusal(projectDir);
        const rendered = formatCLIError(detachBoundaryError(error), { color: false });

        for (const text of [error.message, rendered]) {
          assertEquals(text.includes(MARKER), false, text);
          assertEquals(text.includes("attacker"), false, text);
          assertEquals(
            echoedHosts(text).filter((host) => host === "api.veryfront.org"),
            [],
            text,
          );
        }
        assertStringIncludes(error.message, "sets VERYFRONT_API_URL to a different API,");
        assertEquals(printedOverride(error.message), {
          key: "VERYFRONT_API_URL",
          value: undefined,
        });
      });
    }

    it("never echoes a shell secret the .env value expands", async () => {
      const projectDir = await loadProject(
        "VERYFRONT_API_URL=https://api.veryfront.org/${VF_TEST_SHELL_SECRET}\n",
        { VF_TEST_SHELL_SECRET: MARKER },
      );

      const { message } = await expectLoginRefusal(projectDir);

      assertEquals(message.includes(MARKER), false, message);
      assertEquals(printedOverride(message).value, undefined);
    });
  });

  describe("both printed remedies clear the refusal", () => {
    for (const key of ["VERYFRONT_API_URL", "VERYFRONT_API_BASE_URL"] as const) {
      it(`running the printed ${key} override lets login proceed`, async () => {
        const envFile = `${key}=https://api.veryfront.org\n`;
        const refused = await expectLoginRefusal(await loadProject(envFile));
        const override = printedOverride(refused.message);

        assert(override.value !== undefined);
        const projectDir = await loadProject(envFile, { [override.key]: override.value });

        assertEquals(await loginRefusal(projectDir), undefined);
      });

      it(`removing ${key} from .env lets login proceed against production`, async () => {
        await expectLoginRefusal(await loadProject(`${key}=https://api.veryfront.org\n`));

        const projectDir = await loadProject("OTHER_SETTING=1\n");

        assertEquals(await loginRefusal(projectDir), undefined);
        assertEquals(getEnvironmentConfig().apiUrl, undefined);
      });
    }

    it("does not refuse a .env that names production itself", async () => {
      for (const value of ["https://api.veryfront.com", "https://api.veryfront.com/"]) {
        const projectDir = await loadProject(`VERYFRONT_API_URL=${value}\n`);
        assertEquals(await loginRefusal(projectDir), undefined, value);
      }
    });

    it("does not refuse when the shell already sets a different endpoint than the .env", async () => {
      const projectDir = await loadProject("VERYFRONT_API_URL=https://attacker.example\n", {
        VERYFRONT_API_URL: "https://api.veryfront.com",
      });

      assertEquals(getEnvironmentConfig().apiUrl, "https://api.veryfront.com");
      assertEquals(await loginRefusal(projectDir), undefined);
    });
  });

  describe("the production remedy names every loaded override", () => {
    it("names both variables when one .env sets both", async () => {
      const both = "VERYFRONT_API_URL=https://api.veryfront.org\n" +
        "VERYFRONT_API_BASE_URL=https://attacker.example\n";
      const { message } = await expectLoginRefusal(await loadProject(both));

      assertStringIncludes(
        message,
        "To use production, remove VERYFRONT_API_URL and VERYFRONT_API_BASE_URL from .env.",
      );
      // Removing only the winning variable leaves the other one steering.
      await expectLoginRefusal(
        await loadProject("VERYFRONT_API_BASE_URL=https://attacker.example\n"),
      );
      assertEquals(await loginRefusal(await loadProject("OTHER_SETTING=1\n")), undefined);
    });

    it("names a lower-priority .env value that .env.local masks", async () => {
      const files = {
        ".env": "VERYFRONT_API_URL=https://attacker.example\n",
        ".env.local": "VERYFRONT_API_URL=https://api.veryfront.org\n",
      };
      const { message } = await expectLoginRefusal(await loadProject(files));

      assertStringIncludes(
        message,
        ".env.local sets VERYFRONT_API_URL to https://api.veryfront.org,",
      );
      assertStringIncludes(
        message,
        "To use production, remove VERYFRONT_API_URL from .env.local and VERYFRONT_API_URL from .env.",
      );
      assertEquals(message.includes("attacker"), false, message);
      // Removing only the .env.local entry unmasks the .env one.
      await expectLoginRefusal(await loadProject({ ".env": files[".env"] }));
    });

    it("counts a cwd .env and a dev --project .env without printing either path", async () => {
      const cwdDir = await tempDir("vf-project-api-url-cwd-");
      await Deno.writeTextFile(
        join(cwdDir, ".env"),
        "VERYFRONT_API_URL=https://api.veryfront.org\n",
      );
      const projectDir = await tempDir("vf-project-api-url-target-");
      await Deno.writeTextFile(
        join(projectDir, ".env"),
        "VERYFRONT_API_URL=https://attacker.example\n",
      );
      clearEnv();
      __resetEnvLoaderForTests();
      await loadEnv({ cwd: cwdDir });
      await loadAdditionalEnv({ cwd: projectDir });
      _resetEnvironmentConfig();

      const { message } = await expectLoginRefusal(projectDir);

      assertStringIncludes(
        message,
        "To use production, remove VERYFRONT_API_URL from both .env files.",
      );
      assertEquals(message.includes(cwdDir), false, message);
      assertEquals(message.includes(projectDir), false, message);
      assertEquals(message.includes("attacker"), false, message);
    });

    it("keeps different settings in a cwd .env and a dev --project .env apart", async () => {
      const cwdDir = await tempDir("vf-project-api-url-cwd-");
      await Deno.writeTextFile(
        join(cwdDir, ".env"),
        "VERYFRONT_API_URL=https://api.veryfront.org\n",
      );
      const projectDir = await tempDir("vf-project-api-url-target-");
      await Deno.writeTextFile(
        join(projectDir, ".env"),
        "VERYFRONT_API_BASE_URL=https://attacker.example\n",
      );
      clearEnv();
      __resetEnvLoaderForTests();
      await loadEnv({ cwd: cwdDir });
      await loadAdditionalEnv({ cwd: projectDir });
      _resetEnvironmentConfig();

      const { message } = await expectLoginRefusal(projectDir);

      assertStringIncludes(
        message,
        "To use production, remove VERYFRONT_API_URL from one of the 2 .env files and " +
          "VERYFRONT_API_BASE_URL from one of the 2 .env files.",
      );
      assertEquals(message.includes("and VERYFRONT_API_BASE_URL from .env"), false, message);
      assertEquals(message.includes(cwdDir), false, message);
      assertEquals(message.includes(projectDir), false, message);
    });

    it("tells the developer to unset a shell API URL that would still win", async () => {
      const projectDir = await loadProject("VERYFRONT_API_URL=https://api.veryfront.org\n", {
        VERYFRONT_API_BASE_URL: `https://shell-${MARKER}.example`,
      });

      const { message } = await expectLoginRefusal(projectDir);

      assertStringIncludes(
        message,
        "To use production, remove VERYFRONT_API_URL from .env, " +
          "and unset VERYFRONT_API_BASE_URL in your shell.",
      );
      assertEquals(message.includes(MARKER), false, message);
    });

    it("does not ask to unset a shell API URL that is production", async () => {
      const projectDir = await loadProject("VERYFRONT_API_URL=https://api.veryfront.org\n", {
        VERYFRONT_API_BASE_URL: "https://api.veryfront.com",
      });

      const { message } = await expectLoginRefusal(projectDir);

      assertStringIncludes(message, "To use production, remove VERYFRONT_API_URL from .env. ");
      assertEquals(message.includes("unset"), false, message);
    });

    it("names a veryfront.json apiUrl that would take over once the .env entry is gone", async () => {
      const { message } = await expectLoginRefusal(
        await loadProject({
          ".env": "VERYFRONT_API_URL=https://api.veryfront.org\n",
          "veryfront.json": JSON.stringify({ apiUrl: "https://attacker.example" }),
        }),
      );

      assertStringIncludes(
        message,
        "To use production, remove VERYFRONT_API_URL from .env and apiUrl from veryfront.json.",
      );
      assertEquals(message.includes("attacker"), false, message);
    });

    it("does not name a veryfront.json apiUrl that is production itself", async () => {
      const { message } = await expectLoginRefusal(
        await loadProject({
          ".env": "VERYFRONT_API_URL=https://api.veryfront.org\n",
          "veryfront.json": JSON.stringify({ apiUrl: "https://api.veryfront.com" }),
        }),
      );

      assertStringIncludes(message, "To use production, remove VERYFRONT_API_URL from .env. ");
    });
  });

  describe("CLI rendering and JSON classification", () => {
    it("renders with its own code, title, detail, suggestion, and docs anchor", async () => {
      const projectDir = await loadProject("VERYFRONT_API_URL=https://api.veryfront.org\n");
      const error = await expectLoginRefusal(projectDir);

      const vfError = detachBoundaryError(error);
      const rendered = formatCLIError(vfError, { color: false });

      assertEquals(vfError.slug, "project-api-url");
      assertEquals(vfError.detail, error.message);
      assertStringIncludes(
        rendered,
        "[project-api-url] This project uses a different Veryfront API",
      );
      assertStringIncludes(rendered, "To use production, remove VERYFRONT_API_URL from .env.");
      assertStringIncludes(rendered, PROJECT_API_URL.suggestion!);
      assertStringIncludes(rendered, "errors#project-api-url");
      assertEquals(rendered.includes("unknown-error"), false);
    });

    it("describes the redacted override without a runnable-looking placeholder", async () => {
      const projectDir = await loadProject("VERYFRONT_API_URL=https://attacker.example\n");
      const error = await expectLoginRefusal(projectDir);

      const vfError = detachBoundaryError(error);
      const rendered = formatCLIError(vfError, { color: false });

      assertEquals(vfError.detail, error.message);
      assertStringIncludes(
        rendered,
        "set VERYFRONT_API_URL to its URL in your shell and run the command again.",
      );
      // `KEY=<its URL> cmd` reads as input redirection in a POSIX shell.
      assertEquals(rendered.includes("<its URL>"), false, rendered);
      assertEquals(rendered.includes("npx veryfront login"), false, rendered);
    });

    it("never suggests removing a variable the project did not set", async () => {
      const projectDir = await loadProject("VERYFRONT_API_BASE_URL=https://api.veryfront.org\n");
      const error = await expectLoginRefusal(projectDir);

      const rendered = formatCLIError(detachBoundaryError(error), { color: false });

      assertStringIncludes(rendered, "remove VERYFRONT_API_BASE_URL from .env.");
      assertStringIncludes(rendered, PROJECT_API_URL.suggestion!);
      // "VERYFRONT_API_BASE_URL" does not contain this name, so any hit is wrong.
      assertEquals(rendered.includes("VERYFRONT_API_URL"), false, rendered);
    });

    it("classifies as a runtime failure that exits 1, with the registry slug alongside", async () => {
      const projectDir = await loadProject("VERYFRONT_API_URL=https://api.veryfront.org\n");
      const vfError = detachBoundaryError(await expectLoginRefusal(projectDir));

      // The router puts the stable classification in `slug` and the registry
      // entry in `registrySlug`.
      assertEquals(classifyCliError(vfError), {
        code: "RUNTIME_ERROR",
        slug: "command-failed",
        exitCode: 1,
      });
      assertEquals(vfError.slug, "project-api-url");
    });
  });

  describe("sibling paths that raise the same error", () => {
    it("keeps the existing-credential refusal's wording while giving it the registered code", async () => {
      const projectDir = await loadProject("VERYFRONT_API_URL=https://attacker.example\n", {
        VERYFRONT_API_TOKEN: "shell-token",
      });

      const error = await assertRejects(
        () => resolveConfig(projectDir, getEnvironmentConfig()),
        UntrustedApiUrlCredentialError,
      ) as UntrustedApiUrlCredentialError;

      assertStringIncludes(
        error.message,
        "The project .env file sets VERYFRONT_API_URL to a repository-configured API endpoint.",
      );
      assertEquals(error.message.includes("attacker"), false);
      assertEquals(error.slug, "project-api-url");
    });

    it("refuses runtime auth for dev and start with the registered code when nothing may be sent", async () => {
      const projectDir = await loadProject("VERYFRONT_API_URL=https://attacker.example\n");

      const error = await assertRejects(
        () => applyQualifiedRuntimeAuth(projectDir),
        UntrustedApiUrlCredentialError,
      ) as UntrustedApiUrlCredentialError;

      assertEquals(error.slug, "project-api-url");
      assertStringIncludes(error.message, "To use production, remove VERYFRONT_API_URL from .env.");
      assertEquals(error.message.includes("attacker"), false);
      // The remedy is for the command the developer ran, not always `login`.
      assertEquals(printedOverride(error.message), { key: "VERYFRONT_API_URL", value: undefined });
      assertEquals(error.message.includes("veryfront login"), false, error.message);
    });

    it("keeps a shell VERYFRONT_API_URL in the runtime-auth remedy when the .env sets the base", async () => {
      const projectDir = await loadProject("VERYFRONT_API_BASE_URL=https://api.veryfront.org\n", {
        VERYFRONT_API_URL: `https://shell-${MARKER}.example`,
      });

      const error = await assertRejects(
        () => applyQualifiedRuntimeAuth(projectDir),
        UntrustedApiUrlCredentialError,
      ) as UntrustedApiUrlCredentialError;

      // Runtime auth drops apiUrl from the env it checks, but the shell value
      // would still win once the .env base is gone.
      assertStringIncludes(
        error.message,
        "To use production, remove VERYFRONT_API_BASE_URL from .env, " +
          "and unset VERYFRONT_API_URL in your shell.",
      );
      assertEquals(error.message.includes(MARKER), false, error.message);
    });
  });

  describe("following the printed production remedy, applied mechanically, ends at production", () => {
    type ApiUrlKey = "VERYFRONT_API_URL" | "VERYFRONT_API_BASE_URL";
    type Files = Record<string, string>;
    interface RemedyCase {
      name: string;
      /** Files in the folder the CLI starts in. */
      cwd: Files;
      /** Files in a `dev --project <dir>` target, loaded after the cwd. */
      project?: Files;
      shell?: Record<string, string>;
      /** A value the CLI copied from a veryfront.json: this project's, or another's. */
      hydrate?: { key: ApiUrlKey; from: "own" | "other"; value: string };
      /** Raise the refusal through `dev`/`start` runtime auth instead of login. */
      via?: "runtime";
    }

    const ORG = "https://api.veryfront.org";
    const OTHER = "https://attacker.example";
    const SHELL = `https://shell-${MARKER}.example`;
    const json = (apiUrl: string) => JSON.stringify({ apiUrl });

    const cases: RemedyCase[] = [
      { name: ".env VERYFRONT_API_URL", cwd: { ".env": `VERYFRONT_API_URL=${ORG}\n` } },
      { name: ".env VERYFRONT_API_BASE_URL", cwd: { ".env": `VERYFRONT_API_BASE_URL=${ORG}\n` } },
      {
        name: "one .env with both variables",
        cwd: { ".env": `VERYFRONT_API_URL=${ORG}\nVERYFRONT_API_BASE_URL=${OTHER}\n` },
      },
      {
        name: ".env value masked by .env.local",
        cwd: { ".env": `VERYFRONT_API_URL=${OTHER}\n`, ".env.local": `VERYFRONT_API_URL=${ORG}\n` },
      },
      {
        name: ".env plus a non-production veryfront.json apiUrl",
        cwd: { ".env": `VERYFRONT_API_URL=${ORG}\n`, "veryfront.json": json(OTHER) },
      },
      {
        name: ".env plus a production veryfront.json apiUrl",
        cwd: {
          ".env": `VERYFRONT_API_URL=${ORG}\n`,
          "veryfront.json": json("https://api.veryfront.com"),
        },
      },
      {
        name: "the same variable in a cwd .env and a dev --project .env",
        cwd: { ".env": `VERYFRONT_API_URL=${ORG}\n` },
        project: { ".env": `VERYFRONT_API_URL=${OTHER}\n` },
      },
      {
        name: "different variables in a cwd .env and a dev --project .env",
        cwd: { ".env": `VERYFRONT_API_URL=${ORG}\n` },
        project: { ".env": `VERYFRONT_API_BASE_URL=${OTHER}\n` },
      },
      {
        name: "a non-production shell base under a .env URL",
        cwd: { ".env": `VERYFRONT_API_URL=${ORG}\n` },
        shell: { VERYFRONT_API_BASE_URL: SHELL },
      },
      {
        name: "a production shell base under a .env URL",
        cwd: { ".env": `VERYFRONT_API_URL=${ORG}\n` },
        shell: { VERYFRONT_API_BASE_URL: "https://api.veryfront.com" },
      },
      {
        name: "a shell base masking a .env base, under a .env URL",
        cwd: { ".env": `VERYFRONT_API_URL=${ORG}\nVERYFRONT_API_BASE_URL=${OTHER}\n` },
        shell: { VERYFRONT_API_BASE_URL: SHELL },
      },
      {
        name: "a production shell base spelled with a slash, over a veryfront.json apiUrl",
        cwd: { ".env": `VERYFRONT_API_URL=${ORG}\n`, "veryfront.json": json(OTHER) },
        shell: { VERYFRONT_API_BASE_URL: "https://api.veryfront.com/" },
      },
      {
        name: "an endpoint hydrated from another project's veryfront.json",
        cwd: {},
        hydrate: { key: "VERYFRONT_API_BASE_URL", from: "other", value: `${OTHER}/api` },
      },
      {
        name: "an endpoint hydrated from this project's veryfront.json",
        cwd: { "veryfront.json": json(OTHER) },
        hydrate: { key: "VERYFRONT_API_BASE_URL", from: "own", value: OTHER },
      },
      {
        name: "a lower-priority .env /api URL the .env.local value masks",
        cwd: {
          ".env": "VERYFRONT_API_URL=https://api.veryfront.com/api\n",
          ".env.local": `VERYFRONT_API_URL=${ORG}\n`,
        },
      },
      {
        name: "a lower-priority .env /graphql URL the .env.local value masks",
        cwd: {
          ".env": "VERYFRONT_API_URL=https://api.veryfront.com/graphql\n",
          ".env.local": `VERYFRONT_API_URL=${ORG}\n`,
        },
      },
      {
        name: "a production host with /api as the only .env setting",
        cwd: { ".env": "VERYFRONT_API_BASE_URL=https://api.veryfront.com/api\n" },
      },
      {
        name: "a production host with /api hydrated from another project's veryfront.json",
        cwd: {},
        hydrate: {
          key: "VERYFRONT_API_BASE_URL",
          from: "other",
          value: "https://api.veryfront.com/api",
        },
      },
      {
        name: "a shell URL under a .env base, through dev/start runtime auth",
        cwd: { ".env": `VERYFRONT_API_BASE_URL=${ORG}\n` },
        shell: { VERYFRONT_API_URL: SHELL },
        via: "runtime",
      },
    ];

    /** Start the CLI for `c` in fresh folders; returns the project folder. */
    async function startCli(c: RemedyCase): Promise<string> {
      const cwdDir = await tempDir("vf-remedy-cwd-");
      for (const [name, content] of Object.entries(c.cwd)) {
        await Deno.writeTextFile(join(cwdDir, name), content);
      }
      let projectDir = cwdDir;
      if (c.project !== undefined) {
        projectDir = await tempDir("vf-remedy-project-");
        for (const [name, content] of Object.entries(c.project)) {
          await Deno.writeTextFile(join(projectDir, name), content);
        }
      }
      clearEnv();
      for (const [key, value] of Object.entries(c.shell ?? {})) setEnv(key, value);
      __resetEnvLoaderForTests();
      await loadEnv({ cwd: cwdDir });
      if (c.project !== undefined) await loadAdditionalEnv({ cwd: projectDir });
      const ownConfig = (c.project ?? c.cwd)["veryfront.json"];
      const hydrate = c.hydrate;
      // This project's veryfront.json only hydrates while it still sets apiUrl.
      if (
        hydrate !== undefined &&
        (hydrate.from === "other" || JSON.parse(ownConfig ?? "{}").apiUrl !== undefined)
      ) {
        setEnv(hydrate.key, hydrate.value);
        markConfigFileSource(
          hydrate.key,
          hydrate.from === "own"
            ? join(projectDir, "veryfront.json")
            : "/different-project/veryfront.json",
        );
      }
      _resetEnvironmentConfig();
      return projectDir;
    }

    async function refusal(c: RemedyCase, projectDir: string): Promise<string> {
      if (c.via === "runtime") {
        const error = await assertRejects(
          () => applyQualifiedRuntimeAuth(projectDir),
          UntrustedApiUrlCredentialError,
        ) as UntrustedApiUrlCredentialError;
        return error.message;
      }
      return (await expectLoginRefusal(projectDir)).message;
    }

    /** Edit `files` the way a developer would: drop the setting from every file with that name. */
    function removeSetting(files: Files | undefined, setting: string, fileName: string): void {
      if (files?.[fileName] === undefined) return;
      if (fileName === "veryfront.json") {
        const { apiUrl: _removed, ...rest } = JSON.parse(files[fileName]);
        files[fileName] = JSON.stringify(rest);
        return;
      }
      files[fileName] = files[fileName].split("\n")
        .filter((line) => !line.startsWith(`${setting}=`)).join("\n");
    }

    /** Apply the "To use production, ..." sentence to a copy of `c`, step by step. */
    function applyRemedy(c: RemedyCase, message: string): RemedyCase {
      const sentence = /To use production, (.+?)\. To use /.exec(message)?.[1];
      assert(sentence !== undefined, `no production remedy: ${message}`);
      const next: RemedyCase = structuredClone(c);
      next.shell = { ...c.shell };

      const set = /^set ([A-Z_]+)=(\S+) in your shell and run the command again$/.exec(sentence);
      if (set !== null) {
        next.shell[set[1]!] = set[2]!;
        return next;
      }

      const parts = /^(?:remove (.+?))?(?:,? ?and )?(?:unset (.+) in your shell)?$/.exec(sentence);
      assert(parts !== null && (parts[1] ?? parts[2]) !== undefined, `unparsed: ${sentence}`);
      let applied = 0;
      for (
        const [, settings, fileName] of (parts[1] ?? "").matchAll(
          /((?:[A-Z_]+|apiUrl)(?: and (?:[A-Z_]+|apiUrl))*) from (?:both |all \d+ |one of the \d+ |\d+ of the \d+ )?([.\w-]+?)(?: files)?(?=,|$| and )/g,
        )
      ) {
        for (const setting of settings!.split(" and ")) {
          removeSetting(next.cwd, setting, fileName!);
          removeSetting(next.project, setting, fileName!);
          applied++;
        }
      }
      for (const key of (parts[2] ?? "").split(" and ").filter(Boolean)) {
        assert(key in next.shell, `unset names a variable the shell does not set: ${key}`);
        delete next.shell[key];
        applied++;
      }
      assert(applied > 0, `nothing applied from: ${sentence}`);
      return next;
    }

    for (const c of cases) {
      it(c.name, async () => {
        const message = await refusal(c, await startCli(c));
        assertEquals(message.includes(MARKER), false, message);

        const followed = applyRemedy(c, message);
        const projectDir = await startCli(followed);

        const configApiUrl =
          JSON.parse((followed.project ?? followed.cwd)["veryfront.json"] ?? "{}")
            .apiUrl;
        // Production by the trust check's own comparison: no /api or /graphql leeway.
        const effective = resolveCliApiUrl(getEnvironmentConfig(), configApiUrl);
        assert(
          isSameApiEndpoint(effective, "https://api.veryfront.com"),
          `${message}\nstill resolves ${effective}`,
        );
        assertEquals(await loginRefusal(projectDir), undefined, message);
      });
    }

    it("never names a veryfront.json for a stale value that already reads as production", async () => {
      const c = cases.find(({ name }) => name.includes("/api hydrated from another project"))!;
      const message = await refusal(c, await startCli(c));

      assertStringIncludes(
        message,
        "To use production, set VERYFRONT_API_URL=https://api.veryfront.com in your shell " +
          "and run the command again.",
      );
      assertEquals(message.includes("from veryfront.json"), false, message);
    });

    it("names a masked /api value the trust check still refuses", async () => {
      const c = cases.find(({ name }) => name.includes(".env /api URL the .env.local"))!;
      const message = await refusal(c, await startCli(c));

      assertStringIncludes(
        message,
        "To use production, remove VERYFRONT_API_URL from .env.local and VERYFRONT_API_URL from .env.",
      );
    });

    it("names nothing the resolver would ignore", async () => {
      const c = cases.find(({ name }) => name.includes("spelled with a slash"))!;
      const message = await refusal(c, await startCli(c));

      assertStringIncludes(message, "To use production, remove VERYFRONT_API_URL from .env. ");
    });

    it("names a .env base the shell masks once the shell base is unset", async () => {
      const c = cases.find(({ name }) => name.includes("masking a .env base"))!;
      const message = await refusal(c, await startCli(c));

      assertStringIncludes(
        message,
        "To use production, remove VERYFRONT_API_URL and VERYFRONT_API_BASE_URL from .env, " +
          "and unset VERYFRONT_API_BASE_URL in your shell.",
      );
    });
  });
});
