import "#veryfront/schemas/_test-setup.ts";

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "#veryfront/compat/path";
import { mkdir, writeTextFile } from "#veryfront/testing/deno-compat";
import { TEST_TIMEOUTS } from "../../../tests/_helpers/constants.ts";
import { withTestContext } from "../../../tests/_helpers/context.ts";
import {
  createTrackedRequests,
  fetchWithTimeout,
  waitForPromiseWithTimeout,
} from "../../../tests/_helpers/server.ts";
import { VERSION } from "#cli/utils";
import {
  defaultModelKeyMismatchLine,
  DEV_ENV_RESTART_LINE,
  NO_INFERENCE_HEADING,
  PROVIDER_KEY_ENV_NAMES,
} from "../../shared/inference-setup.ts";

const NOISY_DEFAULT_FRAGMENTS = [
  "Initializing caches...",
  "Initialization complete",
  "Dev server running at",
  "Listening on http://",
  "Shutting down dev server",
  "declares capabilities",
  "loaded from",
  "Pre-converted schema",
  "Using pre-converted schema",
  "Pod-level module cache initialized",
  "Pod-level ESM cache initialized",
  "Initialized with gateway",
  "Subscribing to ReloadNotifier",
  "Primitive discovery completed",
  "Using import map",
  "built handler",
  "Using runtime model",
  "GET / 200",
  "GET /_ws 101",
  "Neither CORS nor CSRF protection is configured",
  "[HMR] Re-discovered:",
  "triggerReload called",
  "Global cache cleared",
  "Skipping cache invalidation",
  "[CLIENT WARN] Console warning",
  "[HMR] Reloading page:",
] as const;

const DEBUG_EXTENSION_DIAGNOSTICS = [
  "declares capabilities",
  "loaded from",
] as const;

const DEBUG_REQUEST_DIAGNOSTICS = [
  "GET / 200",
] as const;

const DEBUG_API_BUILD_DIAGNOSTICS = [
  "Using import map",
  "built handler",
] as const;

const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");
const DEV_CLI_READY_TIMEOUT_MS = TEST_TIMEOUTS.INTEGRATION;
const DEV_CLI_BOOTSTRAP_OUTPUT_LIMIT = 4_000;

interface CliRun {
  output: () => string;
  request: typeof fetchWithTimeout;
  stop: () => Promise<void>;
}

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_PATTERN, "");
}

function assertIncludesAny(
  output: string,
  candidates: readonly string[],
  message: string,
): void {
  assert(
    candidates.some((fragment) => output.includes(fragment)),
    `${message}\nExpected one of: ${candidates.join(", ")}\nOutput:\n${output}`,
  );
}

async function scaffoldMinimalProject(projectDir: string): Promise<void> {
  await writeTextFile(
    join(projectDir, "veryfront.config.js"),
    `export default {
  title: "Quiet Dev Logs Contract",
  dev: {
    host: "127.0.0.1"
  },
  resolve: {
    importMap: {
      imports: {
        "@/": "./"
      }
    }
  }
};
`,
  );

  await mkdir(join(projectDir, "app", "api", "ping"), { recursive: true });
  await mkdir(join(projectDir, "lib"), { recursive: true });
  await writeTextFile(
    join(projectDir, "app", "page.tsx"),
    `export default function Page() {
  return <main>quiet dev logs page</main>;
}
`,
  );
  await writeTextFile(
    join(projectDir, "lib", "ping.ts"),
    `export const pingPayload = { ok: true };
`,
  );
  await writeTextFile(
    join(projectDir, "app", "api", "ping", "route.ts"),
    `import { pingPayload } from "@/lib/ping.ts";

export function GET() {
  return Response.json(pingPayload);
}
`,
  );
}

function makeChildEnv(
  projectDir: string,
  debugEnv: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: Deno.env.get("PATH") ?? "",
    HOME: projectDir,
    TMPDIR: Deno.env.get("TMPDIR") ?? "/tmp",
    CI: "1",
    DENO_TESTING: "1",
    NO_COLOR: "1",
    NODE_ENV: "development",
    LOG_FORMAT: "text",
    LOG_LEVEL: "INFO",
    VERYFRONT_API_TOKEN: "",
    VERYFRONT_DEBUG: "",
    VERYFRONT_NO_UPDATE_CHECK: "1",
    VF_DISABLE_LRU_INTERVAL: "1",
    SSR_TRANSFORM_PER_PROJECT_LIMIT: "0",
    REVALIDATION_PER_PROJECT_LIMIT: "0",
    ...debugEnv,
  };

  const denoDir = Deno.env.get("DENO_DIR");
  const homeDir = Deno.env.get("HOME");
  if (denoDir) {
    env.DENO_DIR = denoDir;
  } else if (homeDir) {
    env.DENO_DIR = join(homeDir, "Library", "Caches", "deno");
  }

  return env;
}

let devCliBootstrapCachePromise: Promise<void> | undefined;

async function ensureVeryfrontDevCliBootstrapCached(projectDir: string): Promise<void> {
  devCliBootstrapCachePromise ??= cacheVeryfrontDevCliBootstrap(projectDir);
  await devCliBootstrapCachePromise;
}

async function cacheVeryfrontDevCliBootstrap(projectDir: string): Promise<void> {
  const command = new Deno.Command(Deno.execPath(), {
    args: [
      "cache",
      "--unstable-worker-options",
      "--unstable-net",
      "cli/main.ts",
    ],
    cwd: Deno.cwd(),
    clearEnv: true,
    env: makeChildEnv(projectDir),
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  });

  const child = command.spawn();
  const status = child.status;
  const capturedOutput = captureProcessOutput(child);

  let commandStatus: Deno.CommandStatus;
  try {
    commandStatus = await waitForPromiseWithTimeout(
      status,
      TEST_TIMEOUTS.INTEGRATION,
      "veryfront dev CLI cache did not finish before readiness assertions",
    );
  } catch (error) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Process may already have exited.
    }
    try {
      await waitForPromiseWithTimeout(status, 2_000, "dev CLI cache did not stop after SIGTERM");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process may already have exited.
      }
      await status.catch(() => undefined);
    }
    await capturedOutput.done;
    const output = capturedOutput.read();
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}.\n` +
        `childOutput=\n${output}`,
    );
  }

  await capturedOutput.done;
  if (commandStatus.success) return;

  throw new Error(
    `Failed to cache the veryfront dev CLI before readiness assertions ` +
      `(exit code=${commandStatus.code}, signal=${commandStatus.signal ?? "none"}).\n` +
      capturedOutput.read(),
  );
}

function captureProcessOutput(child: Deno.ChildProcess): { read(): string; done: Promise<void> } {
  const decoder = new TextDecoder();
  let captured = "";
  const append = (chunk: string): void => {
    if (captured.length >= DEV_CLI_BOOTSTRAP_OUTPUT_LIMIT) return;
    captured += chunk.slice(0, DEV_CLI_BOOTSTRAP_OUTPUT_LIMIT - captured.length);
  };
  const drain = async (stream: ReadableStream<Uint8Array> | null): Promise<void> => {
    if (!stream) return;
    const reader = stream.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        append(decoder.decode(value, { stream: true }));
      }
      append(decoder.decode());
    } finally {
      reader.releaseLock();
    }
  };

  return {
    read: () => stripAnsi(captured),
    done: Promise.all([drain(child.stdout), drain(child.stderr)]).then(() => undefined),
  };
}

function startVeryfrontDev(
  projectDir: string,
  port: number,
  args: string[] = [],
  env: Record<string, string> = {},
  hmr = false,
): CliRun {
  const command = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      "--unstable-worker-options",
      "--unstable-net",
      "cli/main.ts",
      "dev",
      "--project",
      projectDir,
      "--port",
      String(port),
      ...(hmr ? [] : ["--no-hmr"]),
      ...args,
    ],
    cwd: Deno.cwd(),
    clearEnv: true,
    env: makeChildEnv(projectDir, env),
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  });

  const requests = createTrackedRequests();
  const child = command.spawn();
  const status = child.status;
  const decoder = new TextDecoder();
  let captured = "";

  const drain = async (stream: ReadableStream<Uint8Array> | null): Promise<void> => {
    if (!stream) return;
    const reader = stream.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        captured += decoder.decode(value, { stream: true });
      }
      captured += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  };

  const stdoutDone = drain(child.stdout);
  const stderrDone = drain(child.stderr);

  return {
    output: () => stripAnsi(captured),
    request: requests.fetch,
    stop: async () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process may already have exited.
      }

      try {
        await waitForPromiseWithTimeout(status, 2_000, "dev server did not stop after SIGTERM");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may already have exited.
        }
        await status;
      }

      await Promise.all([stdoutDone, stderrDone]);
      await requests.settle();
    },
  };
}

interface PageReader {
  read(): Promise<ReadableStreamReadResult<Uint8Array>>;
  cancel(): Promise<void>;
  releaseLock(): void;
}

interface PageResponse {
  readonly status: number;
  readonly body: { getReader(): PageReader } | null;
}

type PageRequest = (url: string, timeoutMs: number) => Promise<PageResponse>;

async function waitForPageContent(
  port: number,
  expected: string,
  timeoutMs: number = TEST_TIMEOUTS.SERVER_STARTUP,
  requestPage: PageRequest = fetchWithTimeout,
  requestTimeoutMs = 1_000,
  diagnostics: () => string = () => "",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let attempts = 0;
  let lastStatus: number | undefined;
  let lastContent = "";
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const remainingMs = deadline - Date.now();
      const response = await requestPage(
        `http://127.0.0.1:${port}/`,
        Math.max(1, Math.min(requestTimeoutMs, remainingMs)),
      );
      attempts++;
      lastStatus = response.status;
      const content = await readResponseTextAndRelease(response);
      lastContent = content.slice(0, 500);
      if (response.status === 200 && content.includes(expected)) return;
    } catch (error) {
      attempts++;
      lastError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `Timed out waiting for page content "${expected}" after ${attempts} attempts` +
      `
lastStatus=${lastStatus ?? "none"}` +
      `
lastError=${lastError}` +
      `
lastContent=${lastContent}` +
      `
childOutput=
${diagnostics()}`,
  );
}

async function readResponseTextAndRelease(response: PageResponse): Promise<string> {
  const body = response.body;
  if (body === null) return "";

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let content = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return content + decoder.decode();
      content += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function requestPageAndApi(
  port: number,
  request: typeof fetchWithTimeout,
  diagnostics: () => string = () => "",
): Promise<void> {
  await waitForPageContent(
    port,
    "quiet dev logs page",
    DEV_CLI_READY_TIMEOUT_MS,
    request,
    3_000,
    diagnostics,
  );

  const apiResponse = await request(`http://127.0.0.1:${port}/api/ping`);
  try {
    assertEquals(apiResponse.status, 200);
    assertEquals(await apiResponse.json(), { ok: true });
  } finally {
    await apiResponse.body?.cancel().catch(() => {});
  }
}

describe(
  "veryfront dev output",
  () => {
    it("releases page response readers after successful and failed reads", async () => {
      const failedResponse = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new DOMException("Body read aborted", "AbortError"));
          },
        }),
      );
      const successfulResponse = new Response("updated dev logs page");
      const failedBody = failedResponse.body;
      const successfulBody = successfulResponse.body;
      assert(failedBody !== null);
      assert(successfulBody !== null);

      await assertRejects(
        () => readResponseTextAndRelease(failedResponse),
        DOMException,
        "Body read aborted",
      );
      assertEquals(
        await readResponseTextAndRelease(successfulResponse),
        "updated dev logs page",
      );
      assert(!failedBody.locked);
      assert(!successfulBody.locked);
    });

    it("cancels page readers while polling after successful and failed reads", async () => {
      const cancelled: string[] = [];
      const released: string[] = [];
      const failedResponse: PageResponse = {
        status: 503,
        body: {
          getReader: () => ({
            read: () => Promise.reject(new DOMException("Body read aborted", "AbortError")),
            cancel: () => {
              cancelled.push("failed");
              return Promise.resolve();
            },
            releaseLock: () => released.push("failed"),
          }),
        },
      };
      let successfulRead = false;
      const successfulResponse: PageResponse = {
        status: 200,
        body: {
          getReader: () => ({
            read: (): Promise<ReadableStreamReadResult<Uint8Array>> => {
              if (successfulRead) return Promise.resolve({ done: true, value: undefined });
              successfulRead = true;
              return Promise.resolve({
                done: false,
                value: new TextEncoder().encode("updated dev logs page"),
              });
            },
            cancel: () => {
              cancelled.push("successful");
              return Promise.resolve();
            },
            releaseLock: () => released.push("successful"),
          }),
        },
      };
      const responses = [failedResponse, successfulResponse];
      const requests: Array<{ url: string; timeoutMs: number }> = [];

      await waitForPageContent(4_246, "updated dev logs page", 3_000, (url, timeoutMs) => {
        requests.push({ url, timeoutMs });
        return Promise.resolve(responses.shift()!);
      });

      assertEquals(cancelled, ["failed", "successful"]);
      assertEquals(released, ["failed", "successful"]);
      assertEquals(requests, [
        { url: "http://127.0.0.1:4246/", timeoutMs: 1_000 },
        { url: "http://127.0.0.1:4246/", timeoutMs: 1_000 },
      ]);
    });

    it("keeps polling when a non-200 page response contains the expected content", async () => {
      const responses = [
        new Response("updated dev logs page", { status: 500 }),
        new Response("updated dev logs page", { status: 200 }),
      ];
      const requests: Array<{ url: string; timeoutMs: number }> = [];

      await waitForPageContent(
        4_246,
        "updated dev logs page",
        3_000,
        (url, timeoutMs) => {
          requests.push({ url, timeoutMs });
          return Promise.resolve(responses.shift()!);
        },
        1_000,
      );

      assertEquals(requests, [
        { url: "http://127.0.0.1:4246/", timeoutMs: 1_000 },
        { url: "http://127.0.0.1:4246/", timeoutMs: 1_000 },
      ]);
    });

    it(
      "keeps default dev output focused on readiness and hides routine diagnostics",
      { timeout: TEST_TIMEOUTS.E2E },
      async () => {
        await withTestContext("quiet-dev-output-default", async (context) => {
          await scaffoldMinimalProject(context.projectDir);
          await ensureVeryfrontDevCliBootstrapCached(context.projectDir);
          const port = await context.allocatePort();
          const run = startVeryfrontDev(context.projectDir, port);
          context.addCleanup(run.stop);

          await requestPageAndApi(port, run.request, run.output);
          await run.stop();

          const output = run.output();
          assertStringIncludes(output, `Veryfront (v${VERSION})`);
          assertStringIncludes(output, "App ready");
          assert(!output.includes("Logged in as"));
          assert(!output.includes("Press s to"));

          for (const fragment of NOISY_DEFAULT_FRAGMENTS) {
            assert(
              !output.includes(fragment),
              `default dev output should not include "${fragment}"\nOutput:\n${output}`,
            );
          }
        });
      },
    );

    it(
      "names both ways to get inference when the project has none",
      { timeout: TEST_TIMEOUTS.E2E },
      async () => {
        await withTestContext("dev-output-no-inference", async (context) => {
          await scaffoldMinimalProject(context.projectDir);
          await ensureVeryfrontDevCliBootstrapCached(context.projectDir);
          const port = await context.allocatePort();
          // No login, no linked project, and no provider key in the child env.
          const run = startVeryfrontDev(context.projectDir, port);
          context.addCleanup(run.stop);

          await requestPageAndApi(port, run.request, run.output);
          await run.stop();

          const output = run.output();
          assertStringIncludes(output, "App ready");
          assertStringIncludes(output, NO_INFERENCE_HEADING);
          assertStringIncludes(output, "veryfront login");
          assertStringIncludes(output, "How should your agent get a model?");
          for (const name of PROVIDER_KEY_ENV_NAMES) assertStringIncludes(output, name);
          // dev reads .env once at startup, so a new key needs a restart.
          assertStringIncludes(output, DEV_ENV_RESTART_LINE);
          assert(
            !output.includes("veryfront push"),
            `inference setup must not send the reader to push\nOutput:\n${output}`,
          );
        });
      },
    );

    it(
      "reports a configured provider key and no setup hint",
      { timeout: TEST_TIMEOUTS.E2E },
      async () => {
        await withTestContext("dev-output-provider-key", async (context) => {
          await scaffoldMinimalProject(context.projectDir);
          await ensureVeryfrontDevCliBootstrapCached(context.projectDir);
          const port = await context.allocatePort();
          await writeTextFile(join(context.projectDir, ".env"), 'OPENAI_API_KEY="<API_KEY>"\n');
          const run = startVeryfrontDev(context.projectDir, port);
          context.addCleanup(run.stop);

          await requestPageAndApi(port, run.request, run.output);
          await run.stop();

          const output = run.output();
          assertStringIncludes(output, "Inference");
          assertStringIncludes(output, "OpenAI direct");
          assert(
            !output.includes(NO_INFERENCE_HEADING),
            `a configured key must not be reported as missing\nOutput:\n${output}`,
          );
        });
      },
    );

    it(
      "warns when the default model cannot use the only provider key",
      { timeout: TEST_TIMEOUTS.E2E },
      async () => {
        await withTestContext("dev-output-unused-provider-key", async (context) => {
          await scaffoldMinimalProject(context.projectDir);
          // An agent with no model runs the default OpenAI model, which an
          // Anthropic key cannot serve.
          await mkdir(join(context.projectDir, "agents"), { recursive: true });
          await writeTextFile(
            join(context.projectDir, "agents", "assistant.ts"),
            `import { agent } from "veryfront/agent";

export default agent({ id: "assistant", system: "Answer briefly." });
`,
          );
          await ensureVeryfrontDevCliBootstrapCached(context.projectDir);
          const port = await context.allocatePort();
          const run = startVeryfrontDev(context.projectDir, port, [], {
            ANTHROPIC_API_KEY: "<API_KEY>",
          });
          context.addCleanup(run.stop);

          await requestPageAndApi(port, run.request, run.output);
          await run.stop();

          const output = run.output();
          assertStringIncludes(output, "App ready");
          // A request can still pick an Anthropic model, so the key stays listed.
          assertStringIncludes(output, "Anthropic direct");
          assertStringIncludes(
            output,
            defaultModelKeyMismatchLine(["ANTHROPIC_API_KEY"], { autoRunsDirect: true }),
          );
        });
      },
    );

    it(
      "keeps representative diagnostics visible with --debug",
      { timeout: TEST_TIMEOUTS.E2E },
      async () => {
        await withTestContext("quiet-dev-output-debug", async (context) => {
          await scaffoldMinimalProject(context.projectDir);
          await ensureVeryfrontDevCliBootstrapCached(context.projectDir);
          const port = await context.allocatePort();
          const run = startVeryfrontDev(context.projectDir, port, ["--debug"]);
          context.addCleanup(run.stop);

          await requestPageAndApi(port, run.request, run.output);
          await run.stop();

          const output = run.output();
          assertStringIncludes(output, "App ready");
          assertIncludesAny(
            output,
            DEBUG_EXTENSION_DIAGNOSTICS,
            "--debug should expose extension diagnostics",
          );
          assertIncludesAny(
            output,
            DEBUG_REQUEST_DIAGNOSTICS,
            "--debug should expose request diagnostics",
          );
          assertIncludesAny(
            output,
            DEBUG_API_BUILD_DIAGNOSTICS,
            "--debug should expose API build diagnostics",
          );
        });
      },
    );

    it(
      "reloads changed files without printing routine HMR internals",
      { timeout: TEST_TIMEOUTS.E2E },
      async () => {
        await withTestContext("quiet-dev-output-hmr", async (context) => {
          await scaffoldMinimalProject(context.projectDir);
          await ensureVeryfrontDevCliBootstrapCached(context.projectDir);
          const port = await context.allocatePort();
          const run = startVeryfrontDev(context.projectDir, port, [], {}, true);
          context.addCleanup(run.stop);

          await waitForPageContent(
            port,
            "quiet dev logs page",
            DEV_CLI_READY_TIMEOUT_MS,
            run.request,
            3_000,
            run.output,
          );

          await writeTextFile(
            join(context.projectDir, "app", "page.tsx"),
            `export default function Page() {
  return <main>updated dev logs page</main>;
}
`,
          );

          await waitForPageContent(
            port,
            "updated dev logs page",
            TEST_TIMEOUTS.SERVER_STARTUP,
            run.request,
          );

          await new Promise((resolve) => setTimeout(resolve, 250));
          await run.stop();

          const output = run.output();
          assertStringIncludes(output, "App ready");
          for (const fragment of NOISY_DEFAULT_FRAGMENTS) {
            assert(
              !output.includes(fragment),
              `default HMR output should not include "${fragment}"\nOutput:\n${output}`,
            );
          }
        });
      },
    );
  },
);
