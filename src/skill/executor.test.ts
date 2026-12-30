import { FakeTime } from "#std/testing/time";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import { runWithVeryfrontCloudContextAsync } from "#veryfront/provider/veryfront-cloud/context.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import {
  commandResponse,
  type FetchCall,
  installMockFetch as createSandboxFetchMock,
  jsonResponse,
  type MockResponseEntry,
  textResponse,
} from "../sandbox/sandbox.test-helpers.ts";
import {
  installMockFetch as installHostMockFetch,
  restoreMockFetch as restoreHostMockFetch,
} from "#veryfront/testing/mock-fetch.ts";
import {
  detectLocalTypeScriptRuntime,
  detectRuntime,
  getSkillScriptExecutor,
  LocalScriptExecutor,
} from "./executor.ts";
import { runWithVerifiedSkillScriptExecutionCredential } from "./execution-credential.ts";

const SKILL_ENV_KEYS = [
  "SANDBOX_AUTH_TOKEN",
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_API_USER",
  "TENANT_PROJECT_ID",
  "PROXY_MODE",
  "VERYFRONT_CLI_LOCAL_PROXY_MODE",
  "VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION",
  "VERYFRONT_HOST_DEDICATED_PROJECT_ID",
  "VERYFRONT_EXECUTOR_ALLOCATION_ID",
] as const;

let fetchCalls: FetchCall[] = [];
let fetchResponses: MockResponseEntry[] = [];

function clearSkillEnv(): void {
  for (const key of SKILL_ENV_KEYS) {
    try {
      deleteEnv(key);
    } catch {
      // expected: env may already be unset
    }
  }
}

function mockFetch(responses: MockResponseEntry[]): void {
  fetchCalls = [];
  fetchResponses = [...responses];
  installHostMockFetch(createSandboxFetchMock({ calls: fetchCalls, responses: fetchResponses }));
}

function backgroundCommandResponse(
  status = "completed",
  stdout = "cloud-snapshot\n",
  exitCode: number | null = 0,
): Response {
  return jsonResponse({
    command_id: "script-command",
    command: "script",
    status,
    exit_code: exitCode,
    signal: null,
    started_at: null,
    finished_at: null,
    heartbeat_status: "disabled",
    last_heartbeat_at: null,
    last_heartbeat_error: null,
    heartbeat_failure_count: 0,
    stdout,
    stderr: "",
    stdout_truncated: false,
    stderr_truncated: false,
  });
}

async function executeSandboxCommandBody(
  init?: RequestInit,
  sandboxPathMap: ReadonlyMap<string, string> = new Map(),
): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number;
}> {
  const body = JSON.parse(String(init?.body)) as {
    command: string;
    env?: Record<string, string>;
  };
  let command = body.command;
  for (const [sandboxPath, localPath] of sandboxPathMap) {
    command = command.replaceAll(sandboxPath, localPath);
  }
  const environment = body.env
    ? Object.fromEntries(
      Object.entries(body.env).map(([key, value]) => {
        let mappedValue = value;
        for (const [sandboxPath, localPath] of sandboxPathMap) {
          mappedValue = mappedValue.replaceAll(sandboxPath, localPath);
        }
        return [key, mappedValue];
      }),
    )
    : undefined;
  const output = await new Deno.Command("sh", {
    args: ["-c", command],
    env: environment,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
    exitCode: output.code,
  };
}

function materializeSandboxFiles(
  root: string,
  paths: Map<string, string>,
): MockResponseEntry {
  return async (_input, init) => {
    const files = JSON.parse(String(init?.body)).files as Array<{
      path: string;
      content: string;
    }>;
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index]!;
      const ordinal = paths.size;
      const localPath = `${root}/${ordinal}-staged`;
      paths.set(file.path, localPath);
      if (file.path.endsWith("/token.next")) {
        paths.set(file.path.slice(0, -".next".length), `${root}/${ordinal}-published`);
        paths.set(file.path.slice(0, -"/token.next".length), root);
      }
      await Deno.writeTextFile(localPath, file.content);
    }
    return jsonResponse({
      results: files.map((file) => ({ path: file.path, status: "written", error: null })),
    });
  };
}

/**
 * Builds a token shaped like a run credential, carrying the given scope claim.
 * Nothing verifies it: the executor only reads the scope claim to decide which
 * credential it offers for sandbox control.
 */
function unsignedTokenWithScopes(scopes: string[]): string {
  const payload = btoa(JSON.stringify({ scope: scopes }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  return `test-header.${payload}.test-signature`;
}

function executeSandboxCommandResponse(
  paths: ReadonlyMap<string, string>,
): MockResponseEntry {
  return async (_input, init) => {
    const output = await executeSandboxCommandBody(init, paths);
    return commandResponse([
      { type: "stdout", data: output.stdout },
      { type: "stderr", data: output.stderr },
      { type: "exit", exitCode: output.exitCode },
    ]);
  };
}

function pendingErrorCommandResponse(error: Error): {
  response: Response;
  reject: () => void;
} {
  let rejectBody!: (reason: Error) => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      rejectBody = (reason) => controller.error(reason);
    },
  });

  return {
    response: new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
    reject: () => rejectBody(error),
  };
}

describe("src/skill/executor", () => {
  beforeEach(() => {
    fetchCalls = [];
    fetchResponses = [];
  });

  afterEach(() => {
    restoreHostMockFetch();
    clearSkillEnv();
  });

  describe("detectRuntime", () => {
    it("should detect Python scripts", () => {
      const { command, args } = detectRuntime("scripts/setup.py");
      assertEquals(command, "python3");
      assertEquals(args, ["scripts/setup.py"]);
    });

    it("should detect Bash scripts", () => {
      const { command, args } = detectRuntime("scripts/setup.sh");
      assertEquals(command, "bash");
      assertEquals(args, ["scripts/setup.sh"]);
    });

    it("should detect JavaScript files", () => {
      const { command, args } = detectRuntime("scripts/run.js");
      assertEquals(command, "node");
      assertEquals(args, ["scripts/run.js"]);
    });

    it("should detect TypeScript files", () => {
      if (!isDeno) {
        assertThrows(() => detectRuntime("scripts/run.ts"), TypeError, "no TypeScript runtime");
        return;
      }
      const result = detectRuntime("scripts/run.ts");
      if (isDeno) {
        assertEquals(result.command, "deno", "TypeScript runs under deno");
        assertEquals(
          result.args,
          ["run", "--allow-read", "--allow-env", "--allow-net", "--allow-write", "scripts/run.ts"],
          "deno runs the script with the bounded permission set",
        );
        return;
      }
      assertEquals(result.command, "deno");
    });

    it("should fail closed for local TypeScript outside Deno instead of using npx tsx", () => {
      assertThrows(
        () => detectLocalTypeScriptRuntime("scripts/run.ts", false),
        TypeError,
        "no TypeScript runtime is bundled",
      );
    });

    it("should use direct execution for unknown extensions", () => {
      const { command, args } = detectRuntime("scripts/run.rb");
      assertEquals(command, "scripts/run.rb");
      assertEquals(args, []);
    });
  });

  describe("LocalScriptExecutor", () => {
    it("should execute a simple echo command", async () => {
      const executor = new LocalScriptExecutor();
      const result = await executor.execute({
        scriptPath: "echo",
        args: ["hello"],
      });
      // echo won't be detected as any known extension, so it runs directly
      assertEquals(result.stdout.trim(), "hello");
      assertEquals(result.exitCode, 0);
    });

    it("binds script project and branch environment to trusted executor context", async () => {
      for (
        const { projectId, branch } of [
          { projectId: "trusted-project", branch: "trusted-branch" },
          { projectId: "trusted-project", branch: null },
          { projectId: undefined, branch: undefined },
        ]
      ) {
        const result = await new LocalScriptExecutor().execute({
          scriptPath: "scripts/run.sh",
          scriptContent: 'printf "%s:%s" "$VERYFRONT_PROJECT_ID" "$VERYFRONT_BRANCH_REF"',
          projectId,
          branch,
          env: {
            VERYFRONT_PROJECT_ID: "untrusted-project",
            VERYFRONT_BRANCH_REF: "untrusted-branch",
          },
        });
        assertEquals(result.exitCode, 0);
        assertEquals(result.stdout, `${projectId ?? ""}:${branch ?? "main"}`);
      }
    });

    it("should return timeout exit code when command exceeds timeout", async () => {
      const executor = new LocalScriptExecutor();
      const result = await executor.execute({
        scriptPath: "deno",
        args: ["eval", "await new Promise((r) => setTimeout(r, 1000));"],
        timeoutMs: 50,
      });

      assertEquals(result.exitCode, 124);
      assertEquals(result.stderr.includes("timed out"), true);
    });

    it("executes supplied adapter content instead of the host script path", async () => {
      const hostRoot = await Deno.makeTempDir({ prefix: "vf-skill-host-script-" });
      const hostScriptPath = `${hostRoot}/run.sh`;
      try {
        await Deno.writeTextFile(hostScriptPath, "echo host-content");

        const result = await new LocalScriptExecutor().execute({
          scriptPath: hostScriptPath,
          scriptContent: "echo adapter-content",
        });

        assertEquals(result.exitCode, 0);
        assertEquals(result.stderr, "");
        assertEquals(result.stdout.trim(), "adapter-content");
      } finally {
        await Deno.remove(hostRoot, { recursive: true });
      }
    });

    it("executes supplied adapter content when its path is not on the host", async () => {
      const result = await new LocalScriptExecutor().execute({
        scriptPath: "skills/adapter-only/scripts/run.sh",
        scriptContent: 'printf "adapter-only:%s" "$PWD"',
      });

      assertEquals(result.exitCode, 0);
      assertEquals(result.stderr, "");
      assertEquals(result.stdout.startsWith("adapter-only:"), true);
      assertEquals(result.stdout.includes("veryfront-skill-script-"), true);
    });

    it("preserves the TypeScript media type for materialized adapter content", async () => {
      if (!isDeno) {
        await assertRejects(
          () =>
            new LocalScriptExecutor().execute({
              scriptPath: "skills/adapter-only/scripts/run.ts",
              scriptContent: "console.log(1);",
            }),
          TypeError,
          "no TypeScript runtime",
        );
        return;
      }
      const result = await new LocalScriptExecutor().execute({
        scriptPath: "skills/adapter-only/scripts/run.ts",
        scriptContent: 'const value: string = "adapter-typescript";\nconsole.log(value);',
      });

      assertEquals(result.exitCode, 0);
      assertEquals(result.stderr, "");
      assertEquals(result.stdout.trim(), "adapter-typescript");
    });

    it("materializes sibling modules from the validated script snapshot", async () => {
      if (!isDeno) {
        await assertRejects(
          () =>
            new LocalScriptExecutor().execute({
              scriptPath: "skills/adapter-only/scripts/run.ts",
              scriptContent: "console.log(1);",
            }),
          TypeError,
          "no TypeScript runtime",
        );
        return;
      }
      const result = await new LocalScriptExecutor().execute({
        scriptPath: "skills/adapter-only/scripts/run.ts",
        scriptContent: 'import { message } from "./helper.ts";\nconsole.log(message);',
        scriptSnapshot: {
          entryPath: "scripts/jobs/run.ts",
          files: [
            {
              path: "scripts/jobs/helper.ts",
              content: 'export const message = "snapshot-import";',
            },
            {
              path: "scripts/jobs/run.ts",
              content: 'import { message } from "./helper.ts";\nconsole.log(message);',
            },
          ],
        },
      });

      assertEquals(result.exitCode, 0);
      assertEquals(result.stderr, "");
      assertEquals(result.stdout.trim(), "snapshot-import");
    });

    it("rejects duplicate and non-canonical script snapshot paths", async () => {
      await assertRejects(
        () =>
          new LocalScriptExecutor().execute({
            scriptPath: "scripts/run.sh",
            scriptContent: "echo run",
            scriptSnapshot: {
              entryPath: "scripts/run.sh",
              files: [
                { path: "scripts/run.sh", content: "echo run" },
                { path: "scripts/run.sh", content: "echo duplicate" },
              ],
            },
          }),
        TypeError,
        "duplicate path",
      );
      await assertRejects(
        () =>
          new LocalScriptExecutor().execute({
            scriptPath: "scripts/run.sh",
            scriptContent: "echo run",
            scriptSnapshot: {
              entryPath: "scripts/run.sh",
              files: [{ path: "scripts/../run.sh", content: "echo run" }],
            },
          }),
        TypeError,
        "canonical scripts/ paths",
      );
    });

    it("rejects a script snapshot entry that does not match scriptContent", async () => {
      await assertRejects(
        () =>
          new LocalScriptExecutor().execute({
            scriptPath: "scripts/run.sh",
            scriptContent: "echo validated",
            scriptSnapshot: {
              entryPath: "scripts/run.sh",
              files: [{ path: "scripts/run.sh", content: "echo tampered" }],
            },
          }),
        TypeError,
        "does not match scriptContent",
      );
    });

    it("rejects accessor-backed script snapshots without invoking them", async () => {
      let getterCalls = 0;
      await assertRejects(
        () =>
          new LocalScriptExecutor().execute({
            scriptPath: "scripts/run.sh",
            scriptContent: "echo run",
            scriptSnapshot: {
              entryPath: "scripts/run.sh",
              get files() {
                getterCalls += 1;
                return [{ path: "scripts/run.sh", content: "echo run" }];
              },
            },
          }),
        TypeError,
        "files must be an own data property",
      );
      assertEquals(getterCalls, 0);
    });

    it("rejects a native script changed after framework validation", async () => {
      const root = await Deno.makeTempDir({ prefix: "vf-skill-executor-" });
      const scriptPath = `${root}/run.sh`;
      try {
        await Deno.writeTextFile(scriptPath, "echo changed");

        await assertRejects(
          () =>
            new LocalScriptExecutor().execute({
              scriptPath,
              scriptContent: "echo validated",
              validatedSourceRoot: root,
            }),
          TypeError,
          "changed after validation",
        );
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    });

    it("rejects a native script outside the validated source root", async () => {
      const root = await Deno.makeTempDir({ prefix: "vf-skill-root-" });
      const outside = await Deno.makeTempFile({ prefix: "vf-skill-outside-", suffix: ".sh" });
      try {
        await Deno.writeTextFile(outside, "echo outside");

        await assertRejects(
          () =>
            new LocalScriptExecutor().execute({
              scriptPath: outside,
              scriptContent: "echo outside",
              validatedSourceRoot: root,
            }),
          Error,
        );
      } finally {
        await Deno.remove(root, { recursive: true });
        await Deno.remove(outside);
      }
    });
  });

  describe("getSkillScriptExecutor", () => {
    it("uses cloud execution when VERYFRONT_API_TOKEN is set", () => {
      setEnv("VERYFRONT_API_TOKEN", "vf_test_skill");

      const executor = getSkillScriptExecutor();
      assertEquals(executor.constructor.name, "CloudScriptExecutor");
    });

    it("uses cloud execution when request-scoped credentials are available", async () => {
      const executorType = await runWithRequestContext(
        {
          projectSlug: "skill-test",
          token: "vf_request_token",
        },
        async () => getSkillScriptExecutor().constructor.name,
      );

      assertEquals(executorType, "CloudScriptExecutor");
    });

    for (
      const [name, values] of [
        ["a shared server", { PROXY_MODE: "1" }],
        ["a shared server that may run project code", {
          PROXY_MODE: "1",
          VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1",
        }],
        ["a dedicated server", {
          VERYFRONT_HOST_DEDICATED_PROJECT_ID: "00000000-0000-4000-8000-000000000000",
        }],
        ["a process started for one project", { VERYFRONT_EXECUTOR_ALLOCATION_ID: "test" }],
      ] as const
    ) {
      it(`refuses without a sandbox credential on ${name}`, () => {
        for (const [key, value] of Object.entries(values)) setEnv(key, value);
        assertThrows(() => getSkillScriptExecutor(), Error, "need a cloud sandbox");
      });
    }

    it("keeps local scripts for the CLI's own proxy mode", () => {
      setEnv("PROXY_MODE", "1");
      setEnv("VERYFRONT_CLI_LOCAL_PROXY_MODE", "1");
      assertEquals(getSkillScriptExecutor().constructor.name, "LocalScriptExecutor");
    });

    it("refuses in a request that has no credential", async () => {
      for (
        const run of [
          (check: () => Promise<void>) =>
            runWithRequestContext({ projectSlug: "skill-test", token: "" }, check),
          (check: () => Promise<void>) =>
            runWithVeryfrontCloudContextAsync({ apiToken: "" }, check),
          (check: () => Promise<void>) =>
            runWithVeryfrontCloudContextAsync({ projectSlug: "skill-test" }, check),
        ]
      ) {
        await run(() => {
          assertThrows(() => getSkillScriptExecutor(), Error, "need a cloud sandbox");
          return Promise.resolve();
        });
      }
    });

    it("keeps local scripts for a signed-out eval, whose scope names only its billing group", async () => {
      const executorType = await runWithVeryfrontCloudContextAsync(
        { billingGroupId: "eval" },
        () => Promise.resolve(getSkillScriptExecutor().constructor.name),
      );
      assertEquals(executorType, "LocalScriptExecutor");
    });

    it("keeps SANDBOX_AUTH_TOKEN as an explicit cloud override", () => {
      setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");

      const executor = getSkillScriptExecutor();
      assertEquals(executor.constructor.name, "CloudScriptExecutor");
    });

    it("uses the verified run credential for sandbox creation and the script command", async () => {
      setEnv("VERYFRONT_API_TOKEN", "operator-user-token");
      setEnv("VERYFRONT_API_URL", "https://operator-api.test.com");
      setEnv("VERYFRONT_API_USER", "ambient-user");
      setEnv("TENANT_PROJECT_ID", "ambient-tenant-project");
      let currentAuthToken = "run-credential";
      const materializedRoot = await makeTempDir({ prefix: "vf-sandbox-command-" });
      const sandboxPathMap = new Map<string, string>();
      let executed: Awaited<ReturnType<typeof executeSandboxCommandBody>> | undefined;
      mockFetch([
        () => {
          currentAuthToken = "renewed-run-credential";
          return jsonResponse({
            id: "run-credential-sandbox",
            endpoint: "https://sandbox.example.com",
            status: "running",
            workspace_storage: "ephemeral",
          });
        },
        materializeSandboxFiles(materializedRoot, sandboxPathMap),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        materializeSandboxFiles(materializedRoot, sandboxPathMap),
        executeSandboxCommandResponse(sandboxPathMap),
        async (_input, init) => {
          executed = await executeSandboxCommandBody(init, sandboxPathMap);
          return backgroundCommandResponse("running", "", null);
        },
        () => backgroundCommandResponse("completed", executed?.stdout, executed?.exitCode),
        textResponse(""),
      ]);

      const result = await runWithVerifiedSkillScriptExecutionCredential({
        assertActive() {},
        read: () => ({
          apiUrl: "https://api.test.com",
          authToken: currentAuthToken,
          projectId: "22222222-2222-4222-8222-222222222222",
          projectSlug: "connected-project",
          branch: "main",
          runId: "run-1",
          agentId: "ingestion-agent",
        }),
      }, () =>
        getSkillScriptExecutor().execute({
          scriptPath: "scripts/run.sh",
          scriptContent:
            `printf '%s|%s|%s|%s|%s|%s|%s\n' "$(cat \"$VERYFRONT_API_TOKEN_FILE\")" "$VERYFRONT_API_URL" "$VERYFRONT_PROJECT_ID" "$SAFE_INPUT" "$VERYFRONT_DEFAULT_MODEL" "\${VERYFRONT_API_USER-unset}" "\${TENANT_PROJECT_ID-unset}"`,
          timeoutMs: 60_000,
          env: {
            SAFE_INPUT: "preserved",
            VERYFRONT_DEFAULT_MODEL: "caller-selected-model",
            SANDBOX_AUTH_TOKEN: "caller-sandbox-token",
            VERYFRONT_API_TOKEN: "caller-token",
            VERYFRONT_API_BASE_URL: "https://attacker.example.com",
            VERYFRONT_PUBLIC_API_BASE_URL: "https://public-attacker.example.com",
            VERYFRONT_PROJECT_API_URL: "https://project-attacker.example.com",
            VERYFRONT_PROJECT_ID: "caller-project",
            VERYFRONT_API_USER: "caller-user",
            VERYFRONT_API_PASS: "caller-pass",
            VERYFRONT_RUN_RESULT_PATH: "/tmp/caller-result",
            VERYFRONT_TASK_ENV_JSON: '{"VERYFRONT_API_TOKEN":"nested-caller-token"}',
            TENANT_PROJECT_ID: "caller-tenant-project",
            TENANT_BRANCH: "caller-tenant-branch",
          },
        }));

      await Deno.remove(materializedRoot, { recursive: true });
      assertEquals(result, {
        stdout:
          "renewed-run-credential|https://api.test.com|22222222-2222-4222-8222-222222222222|preserved|caller-selected-model|unset|unset\n",
        stderr: "",
        exitCode: 0,
      });
      assertEquals(
        new Headers(fetchCalls[0]!.init?.headers).get("authorization"),
        "Bearer run-credential",
      );
      assertEquals(
        fetchCalls.slice(1).every((call) => {
          const authorization = new Headers(call.init?.headers).get("authorization");
          return authorization === null || authorization === "Bearer renewed-run-credential";
        }),
        true,
      );
      assertEquals(
        JSON.parse(String(fetchCalls[0]!.init?.body)).project_reference,
        "22222222-2222-4222-8222-222222222222",
      );
      const scriptCommandCall = fetchCalls.find((call) => call.url.endsWith("/commands"));
      const scriptCommandBody = JSON.parse(String(scriptCommandCall?.init?.body)) as {
        command: string;
        env: Record<string, string>;
      };
      const tokenFile = scriptCommandBody.env.VERYFRONT_API_TOKEN_FILE;
      assertEquals(typeof tokenFile, "string");
      if (!tokenFile) throw new Error("renewable credential path missing");
      const command = scriptCommandBody.command;
      assertEquals(scriptCommandBody.env, {
        SAFE_INPUT: "preserved",
        VERYFRONT_DEFAULT_MODEL: "caller-selected-model",
        VERYFRONT_API_TOKEN_FILE: tokenFile,
        VERYFRONT_API_URL: "https://api.test.com",
        VERYFRONT_API_BASE_URL: "https://api.test.com",
        VERYFRONT_PROJECT_API_URL: "https://api.test.com",
        VERYFRONT_PUBLIC_API_BASE_URL: "https://api.test.com",
        VERYFRONT_PROJECT_ID: "22222222-2222-4222-8222-222222222222",
        VERYFRONT_PROJECT_SLUG: "connected-project",
        VERYFRONT_BRANCH_REF: "main",
      });
      assertEquals(command.includes("renewed-run-credential"), false);
      assertEquals(command.includes("SAFE_INPUT=preserved"), false);
      assertEquals(command.includes("operator-user-token"), false);
      assertEquals(command.includes("caller-sandbox-token"), false);
      assertEquals(command.includes("caller-token"), false);
      assertEquals(command.includes("caller-project"), false);
      assertEquals(command.includes("caller-user"), false);
      assertEquals(command.includes("caller-pass"), false);
      assertEquals(command.includes("caller-result"), false);
      assertEquals(command.includes("nested-caller-token"), false);
      assertEquals(command.includes("caller-tenant"), false);
      assertStringIncludes(command, "'-u' 'VERYFRONT_API_USER'");
      assertStringIncludes(command, "'-u' 'VERYFRONT_TASK_ENV_JSON'");
      assertStringIncludes(command, "'-u' 'TENANT_PROJECT_ID'");
      assertEquals(command.includes("'-u' 'VERYFRONT_API_TOKEN'"), true);
      assertEquals(command.includes("'-u' 'VERYFRONT_API_URL'"), false);
      assertEquals(command.includes("'-u' 'VERYFRONT_PROJECT_ID'"), false);
    });

    it("creates the sandbox with the developer credential when the run credential cannot", async () => {
      // `veryfront dev` binds a run credential whose scopes omit sandbox
      // control, so creating the sandbox with it is denied by the API.
      setEnv("VERYFRONT_API_TOKEN", "developer-api-key");
      setEnv("VERYFRONT_API_BASE_URL", "https://api.test.com");
      const runCredential = unsignedTokenWithScopes(["runs:write", "events:write"]);
      const materializedRoot = await makeTempDir({ prefix: "vf-sandbox-command-" });
      const sandboxPathMap = new Map<string, string>();
      let executed: Awaited<ReturnType<typeof executeSandboxCommandBody>> | undefined;
      mockFetch([
        jsonResponse({
          id: "developer-credential-sandbox",
          endpoint: "https://sandbox.example.com",
          status: "running",
          workspace_storage: "ephemeral",
        }),
        materializeSandboxFiles(materializedRoot, sandboxPathMap),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        materializeSandboxFiles(materializedRoot, sandboxPathMap),
        executeSandboxCommandResponse(sandboxPathMap),
        async (_input, init) => {
          executed = await executeSandboxCommandBody(init, sandboxPathMap);
          return backgroundCommandResponse("running", "", null);
        },
        () => backgroundCommandResponse("completed", executed?.stdout, executed?.exitCode),
        textResponse(""),
      ]);

      const result = await runWithVerifiedSkillScriptExecutionCredential({
        assertActive() {},
        read: () => ({
          apiUrl: "https://api.test.com",
          authToken: runCredential,
          projectId: "33333333-3333-4333-8333-333333333333",
          runId: "run-dev",
          agentId: "skills-demo-agent",
        }),
      }, () =>
        getSkillScriptExecutor().execute({
          scriptPath: "scripts/run.sh",
          scriptContent:
            `printf '%s|%s\n' "$(cat "$VERYFRONT_API_TOKEN_FILE")" "$VERYFRONT_PROJECT_ID"`,
          timeoutMs: 60_000,
        }));

      await Deno.remove(materializedRoot, { recursive: true });
      assertEquals(result, {
        stdout: `${runCredential}|33333333-3333-4333-8333-333333333333\n`,
        stderr: "",
        exitCode: 0,
      });
      assertEquals(fetchCalls[0]!.url, "https://api.test.com/sandboxes");
      // The sandbox API calls carry the developer credential, which holds
      // project.sandboxes.manage; the run credential never reaches them.
      assertEquals(
        new Headers(fetchCalls[0]!.init?.headers).get("authorization"),
        "Bearer developer-api-key",
      );
      assertEquals(
        fetchCalls.every((call) => {
          const authorization = new Headers(call.init?.headers).get("authorization");
          return authorization === null || authorization === "Bearer developer-api-key";
        }),
        true,
      );
      // The run credential still selects the project and is the only
      // credential the script receives.
      assertEquals(
        JSON.parse(String(fetchCalls[0]!.init?.body)).project_reference,
        "33333333-3333-4333-8333-333333333333",
      );
      const scriptCommandCall = fetchCalls.find((call, index) =>
        index > 2 && call.url.endsWith("/commands")
      );
      const scriptCommandBody = JSON.parse(String(scriptCommandCall?.init?.body)) as {
        command: string;
        env: Record<string, string>;
      };
      assertEquals(typeof scriptCommandBody.env.VERYFRONT_API_TOKEN_FILE, "string");
      assertEquals(scriptCommandBody.command.includes("developer-api-key"), false);
      assertEquals(scriptCommandBody.command.includes(runCredential), false);
    });

    it("keeps the run credential in control when it carries the sandbox scope", async () => {
      setEnv("VERYFRONT_API_TOKEN", "developer-api-key");
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      const runCredential = unsignedTokenWithScopes(["runs:write", "sandboxes:write"]);
      const materializedRoot = await makeTempDir({ prefix: "vf-sandbox-command-" });
      const sandboxPathMap = new Map<string, string>();
      mockFetch([
        jsonResponse({
          id: "scoped-run-credential-sandbox",
          endpoint: "https://sandbox.example.com",
          status: "running",
          workspace_storage: "ephemeral",
        }),
        materializeSandboxFiles(materializedRoot, sandboxPathMap),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        materializeSandboxFiles(materializedRoot, sandboxPathMap),
        executeSandboxCommandResponse(sandboxPathMap),
        async (_input, init) => {
          const output = await executeSandboxCommandBody(init, sandboxPathMap);
          return backgroundCommandResponse("running", output.stdout, output.exitCode);
        },
        backgroundCommandResponse("completed", "scoped\n", 0),
        textResponse(""),
      ]);

      await runWithVerifiedSkillScriptExecutionCredential({
        assertActive() {},
        read: () => ({
          apiUrl: "https://api.test.com",
          authToken: runCredential,
          projectId: "44444444-4444-4444-8444-444444444444",
          runId: "run-hosted",
          agentId: "skills-demo-agent",
        }),
      }, () =>
        getSkillScriptExecutor().execute({
          scriptPath: "scripts/run.sh",
          scriptContent: `printf 'scoped\n'`,
          timeoutMs: 60_000,
        }));

      await Deno.remove(materializedRoot, { recursive: true });
      assertEquals(
        new Headers(fetchCalls[0]!.init?.headers).get("authorization"),
        `Bearer ${runCredential}`,
      );
    });

    it("keeps a verified run credential out of command history", async () => {
      const materializedRoot = await makeTempDir({ prefix: "vf-sandbox-command-" });
      const sandboxPathMap = new Map<string, string>();
      mockFetch([
        jsonResponse({
          id: "sync-run-credential-sandbox",
          endpoint: "https://sandbox.example.com",
          status: "running",
          workspace_storage: "ephemeral",
        }),
        materializeSandboxFiles(materializedRoot, sandboxPathMap),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        materializeSandboxFiles(materializedRoot, sandboxPathMap),
        executeSandboxCommandResponse(sandboxPathMap),
        async (_input, init) => {
          const output = await executeSandboxCommandBody(init, sandboxPathMap);
          return backgroundCommandResponse("running", output.stdout, output.exitCode);
        },
        backgroundCommandResponse(
          "completed",
          "sync-run-credential|22222222-2222-4222-8222-222222222222\n",
          0,
        ),
        textResponse(""),
      ]);

      const result = await runWithVerifiedSkillScriptExecutionCredential({
        assertActive() {},
        read: () => ({
          apiUrl: "https://api.test.com",
          authToken: "sync-run-credential",
          projectId: "22222222-2222-4222-8222-222222222222",
          runId: "run-sync",
          agentId: "ingestion-agent",
        }),
      }, () =>
        getSkillScriptExecutor().execute({
          scriptPath: "scripts/run.sh",
          scriptContent:
            `printf '%s|%s\n' "$(cat \"$VERYFRONT_API_TOKEN_FILE\")" "$VERYFRONT_PROJECT_ID"`,
          timeoutMs: 50_000,
        }));

      await Deno.remove(materializedRoot, { recursive: true });
      assertEquals(result, {
        stdout: "sync-run-credential|22222222-2222-4222-8222-222222222222\n",
        stderr: "",
        exitCode: 0,
      });
      const scriptCommandCall = fetchCalls.find((call, index) =>
        index > 2 && call.url.endsWith("/commands")
      );
      const body = JSON.parse(String(scriptCommandCall?.init?.body)) as {
        command: string;
        env: Record<string, string>;
      };
      assertEquals(body.command.includes("sync-run-credential"), false);
      assertEquals(body.env.VERYFRONT_API_TOKEN, undefined);
      assertEquals(typeof body.env.VERYFRONT_API_TOKEN_FILE, "string");
      assertEquals(body.env.VERYFRONT_API_BASE_URL, "https://api.test.com");
    });

    it("publishes a renewed run credential while a script remains active", async () => {
      let currentAuthToken = "initial-run-credential";
      let scriptCommandInit: RequestInit | undefined;
      const materializedRoot = await makeTempDir({ prefix: "vf-sandbox-renewal-" });
      const sandboxPathMap = new Map<string, string>();
      mockFetch([
        jsonResponse({
          id: "renewing-run-credential-sandbox",
          endpoint: "https://sandbox.example.com",
          status: "running",
          workspace_storage: "ephemeral",
        }),
        materializeSandboxFiles(materializedRoot, sandboxPathMap),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        materializeSandboxFiles(materializedRoot, sandboxPathMap),
        executeSandboxCommandResponse(sandboxPathMap),
        (_input, init) => {
          scriptCommandInit = init;
          return backgroundCommandResponse("running", "", null);
        },
        () => {
          currentAuthToken = "renewed-run-credential";
          return backgroundCommandResponse("running", "", null);
        },
        materializeSandboxFiles(materializedRoot, sandboxPathMap),
        executeSandboxCommandResponse(sandboxPathMap),
        async () => {
          if (!scriptCommandInit) throw new Error("script command was not started");
          const output = await executeSandboxCommandBody(scriptCommandInit, sandboxPathMap);
          if (output.exitCode !== 0) {
            throw new Error(`Late script command failed: ${output.stderr}`);
          }
          return backgroundCommandResponse(
            "completed",
            output.stdout,
            output.exitCode,
          );
        },
        textResponse(""),
      ]);

      const result = await runWithVerifiedSkillScriptExecutionCredential({
        assertActive() {},
        read: () => ({
          apiUrl: "https://api.test.com",
          authToken: currentAuthToken,
          projectId: "22222222-2222-4222-8222-222222222222",
          runId: "run-renewal",
          agentId: "extraction-agent",
        }),
      }, () =>
        getSkillScriptExecutor().execute({
          scriptPath: "scripts/run.sh",
          scriptContent: 'cat "$VERYFRONT_API_TOKEN_FILE"',
          timeoutMs: 60_000,
        }));

      await Deno.remove(materializedRoot, { recursive: true });
      assertEquals(result, {
        stdout: "renewed-run-credential\n",
        stderr: "",
        exitCode: 0,
      });
      assertEquals(
        new Headers(fetchCalls[7]!.init?.headers).get("authorization"),
        "Bearer renewed-run-credential",
      );
      const scriptCommand = JSON.parse(String(fetchCalls[5]!.init?.body)) as {
        command: string;
        env: Record<string, string>;
      };
      assertEquals(scriptCommand.command.includes("initial-run-credential"), false);
      assertEquals(scriptCommand.command.includes("renewed-run-credential"), false);
      assertEquals(typeof scriptCommand.env.VERYFRONT_API_TOKEN_FILE, "string");
      assertEquals(scriptCommand.env.VERYFRONT_API_TOKEN, undefined);
      assertStringIncludes(scriptCommand.command, "'-u' 'VERYFRONT_API_TOKEN'");
    });

    it("cancels and deletes the sandbox before an aborted execution settles", async () => {
      const controller = new AbortController();
      const abortError = new Error("run canceled");
      let currentAuthToken = "initial-run-credential";
      let reportCommandStarted!: () => void;
      const commandStarted = new Promise<void>((resolve) => reportCommandStarted = resolve);
      let reportDeleteStarted!: () => void;
      const deleteStarted = new Promise<void>((resolve) => reportDeleteStarted = resolve);
      let releaseDelete!: () => void;
      const deleteResponse = new Promise<Response>((resolve) => {
        releaseDelete = () => resolve(textResponse(""));
      });
      mockFetch([
        () => {
          currentAuthToken = "renewed-run-credential";
          return jsonResponse({
            id: "abort-cleanup",
            endpoint: "https://sandbox.example.com",
            status: "running",
            workspace_storage: "ephemeral",
          });
        },
        (_input, init) =>
          jsonResponse({
            results: JSON.parse(String(init?.body)).files.map((file: { path: string }) => ({
              path: file.path,
              status: "written",
              error: null,
            })),
          }),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        (_input, init) =>
          jsonResponse({
            results: JSON.parse(String(init?.body)).files.map((file: { path: string }) => ({
              path: file.path,
              status: "written",
              error: null,
            })),
          }),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        backgroundCommandResponse("running", "", null),
        () => {
          reportCommandStarted();
          return new Promise<Response>(() => {});
        },
        backgroundCommandResponse("canceled", "", null),
        () => {
          reportDeleteStarted();
          return deleteResponse;
        },
      ]);

      let settled = false;
      const execution = runWithVerifiedSkillScriptExecutionCredential({
        assertActive() {},
        read: () => ({
          apiUrl: "https://api.test.com",
          authToken: currentAuthToken,
          projectId: "22222222-2222-4222-8222-222222222222",
          runId: "run-abort",
          agentId: "ingestion-agent",
        }),
      }, () =>
        getSkillScriptExecutor().execute({
          scriptPath: "scripts/run.sh",
          scriptContent: "sleep 30",
          timeoutMs: 60_000,
          abortSignal: controller.signal,
        })).finally(() => settled = true);
      await commandStarted;
      controller.abort(abortError);
      await deleteStarted;
      await Promise.resolve();
      assertEquals(settled, false);
      assertEquals(fetchCalls[7]!.url.endsWith("/commands/script-command/cancel"), true);
      assertEquals(fetchCalls[8]!.init?.method, "DELETE");
      assertEquals(
        new Headers(fetchCalls[0]!.init?.headers).get("authorization"),
        "Bearer initial-run-credential",
      );
      assertEquals(
        new Headers(fetchCalls[7]!.init?.headers).get("authorization"),
        "Bearer renewed-run-credential",
      );
      assertEquals(
        new Headers(fetchCalls[8]!.init?.headers).get("authorization"),
        "Bearer renewed-run-credential",
      );
      releaseDelete();
      let rejection: unknown;
      try {
        await execution;
      } catch (error) {
        rejection = error;
      }
      assertEquals(rejection, abortError);
      assertEquals(settled, true);
    });

    it("rejects changed native content before creating a cloud sandbox", async () => {
      setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");
      const root = await Deno.makeTempDir({ prefix: "vf-cloud-skill-executor-" });
      const scriptPath = `${root}/run.sh`;
      try {
        await Deno.writeTextFile(scriptPath, "echo changed");

        await assertRejects(
          () =>
            getSkillScriptExecutor().execute({
              scriptPath,
              scriptContent: "echo validated",
              validatedSourceRoot: root,
            }),
          TypeError,
          "changed after validation",
        );
        assertEquals(fetchCalls.length, 0);
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    });

    for (const authSource of ["SANDBOX_AUTH_TOKEN", "VERYFRONT_API_TOKEN"] as const) {
      it(`cancels cloud sandbox provisioning with ${authSource}`, async () => {
        const controller = new AbortController();
        const cancellation = new Error("Provisioning canceled by the caller");
        setEnv(authSource, "sandbox-token");
        setEnv("VERYFRONT_API_URL", "https://api.test.com");
        mockFetch([
          (_input, init) => {
            const signal = init?.signal;
            if (!signal) throw new Error("Provisioning did not receive cancellation");
            return new Promise<Response>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              controller.abort(cancellation);
            });
          },
        ]);

        await assertRejects(
          () =>
            getSkillScriptExecutor().execute({
              projectId: "trusted-project",
              scriptPath: "scripts/run.sh",
              scriptContent: "echo bound",
              abortSignal: controller.signal,
            }),
          Error,
          cancellation.message,
        );
        assertEquals(fetchCalls.length, 1);
      });

      it(`binds cloud script sandboxes to the trusted project with ${authSource}`, async () => {
        const controller = new AbortController();
        setEnv(authSource, "sandbox-token");
        setEnv("VERYFRONT_API_URL", "https://api.test.com");
        mockFetch([
          (_input, init) => {
            assertEquals(JSON.parse(String(init?.body)).project_reference, "trusted-project");
            assertEquals(new Headers(init?.headers).get("authorization"), "Bearer sandbox-token");
            assertEquals(init?.signal?.aborted, false);
            return jsonResponse({
              id: "project-script",
              endpoint: "https://sandbox.example.com",
              status: "running",
            });
          },
          (_input, init) => {
            const body = JSON.parse(String(init?.body)) as { files: Array<{ path: string }> };
            assertEquals(
              body.files.every((file) =>
                file.path.startsWith("/workspace/.veryfront-skill-script-")
              ),
              true,
            );
            return jsonResponse({
              results: body.files.map((file) => ({
                path: file.path,
                status: "written",
                error: null,
              })),
            });
          },
          commandResponse([{ type: "exit", exitCode: 0 }]),
          commandResponse([{ type: "stdout", data: "bound" }, { type: "exit", exitCode: 0 }]),
          textResponse(""),
        ]);
        const result = await getSkillScriptExecutor().execute({
          projectId: "trusted-project",
          branch: "trusted-branch",
          scriptPath: "scripts/run.sh",
          scriptContent: "echo bound",
          timeoutMs: 1000,
          abortSignal: controller.signal,
          env: {
            VERYFRONT_PROJECT_ID: "untrusted-project",
            VERYFRONT_BRANCH_REF: "untrusted-branch",
          },
        });
        const invocation = JSON.parse(String(fetchCalls[3]!.init?.body)) as {
          command: string;
          env: Record<string, string>;
        };
        assertEquals(invocation.env.VERYFRONT_PROJECT_ID, "trusted-project");
        assertEquals(invocation.env.VERYFRONT_BRANCH_REF, "trusted-branch");
        assertEquals(JSON.stringify(invocation).includes("untrusted-"), false);
        assertEquals(result, { stdout: "bound", stderr: "", exitCode: 0 });
        assertEquals(fetchCalls.filter((call) => call.init?.method === "DELETE").length, 1);
      });
    }

    it("preserves sandbox rejection when trusted project binding is missing", async () => {
      setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      mockFetch([
        (_input, init) => {
          const body = JSON.parse(String(init?.body));
          assertEquals(body.project_reference, undefined);
          assertEquals(body.environment_id, undefined);
          return textResponse("Sandbox requires a project binding", 400);
        },
      ]);
      await assertRejects(
        () =>
          getSkillScriptExecutor().execute({
            scriptPath: "scripts/run.sh",
            scriptContent: "echo unbound",
            env: { VERYFRONT_PROJECT_ID: "untrusted-project" },
          }),
        Error,
        "Failed to create sandbox",
      );
      assertEquals(fetchCalls.length, 1);
    });

    for (const storage of ["ephemeral", "persistent"] as const) {
      it(`uploads and deletes its disposable ${storage} script workspace`, async () => {
        setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");
        setEnv("VERYFRONT_API_URL", "https://api.test.com");
        mockFetch([
          jsonResponse({
            id: "session-snapshot",
            endpoint: "https://sandbox.example.com",
            status: "running",
            workspace_storage: storage,
          }),
          (_input, init) => {
            const body = JSON.parse(String(init?.body)) as { files: Array<{ path: string }> };
            assertEquals(
              body.files.every((file) =>
                file.path.startsWith("/workspace/.veryfront-skill-script-")
              ),
              true,
            );
            return jsonResponse({
              results: body.files.map((file) => ({
                path: file.path,
                status: "written",
                error: null,
              })),
            });
          },
          commandResponse([{ type: "exit", exitCode: 0 }]),
          backgroundCommandResponse("running", "", null),
          backgroundCommandResponse(),
          textResponse(""),
        ]);

        const result = await getSkillScriptExecutor().execute({
          scriptPath: "scripts/run.ts",
          scriptContent: 'import "./helper.ts";',
          scriptSnapshot: {
            entryPath: "scripts/jobs/run.ts",
            files: [
              { path: "scripts/jobs/helper.ts", content: "export {};" },
              { path: "scripts/jobs/run.ts", content: 'import "./helper.ts";' },
            ],
          },
        });

        assertEquals(fetchCalls.filter((call) => call.init?.method === "DELETE").length, 1);
        assertEquals(result, { stdout: "cloud-snapshot\n", stderr: "", exitCode: 0 });
        assertEquals(fetchCalls[3]!.url.endsWith("/commands"), true);
        assertEquals(JSON.parse(String(fetchCalls[3]!.init?.body)).timeout_seconds, 60);
        const body = JSON.parse(fetchCalls[1]!.init?.body?.toString() ?? "{}") as {
          files: Array<{ path: string; content: string }>;
        };
        assertEquals(body.files.length, 2);
        assertEquals(body.files[0]!.path.endsWith("/scripts/jobs/helper.ts"), true);
        assertEquals(body.files[1]!.path.endsWith("/scripts/jobs/run.ts"), true);
        assertStringIncludes(
          fetchCalls[3]!.init?.body?.toString() ?? "",
          "cd '/workspace/.veryfront-skill-script-",
        );
        const scriptCommand = JSON.parse(String(fetchCalls[3]!.init?.body)) as {
          command: string;
        };
        assertStringIncludes(scriptCommand.command, "'npx' 'tsx'");
        assertEquals(scriptCommand.command.includes("'deno' 'run'"), false);
      });
    }

    it("deletes its disposable persistent workspace after script upload fails", async () => {
      setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      mockFetch([
        jsonResponse({
          id: "failed-upload",
          endpoint: "https://sandbox.example.com",
          status: "running",
          workspace_storage: "persistent",
        }),
        textResponse("upload failed", 503),
        textResponse(""),
      ]);
      await assertRejects(
        () =>
          getSkillScriptExecutor().execute({
            scriptPath: "scripts/run.sh",
            scriptContent: "echo disposable",
          }),
        Error,
        "Write files failed: 503",
      );
      assertEquals(
        fetchCalls.filter((call) => call.init?.method === "DELETE").map((call) =>
          new URL(call.url).pathname
        ),
        [
          "/sandboxes/failed-upload",
        ],
      );
    });

    for (const timeoutSeconds of [50, 60, 300]) {
      it(`preserves the cloud script timeout of ${timeoutSeconds} seconds`, async () => {
        setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");
        setEnv("VERYFRONT_API_URL", "https://api.test.com");
        mockFetch([
          jsonResponse({
            id: "timeout-parity",
            endpoint: "https://sandbox.example.com",
            status: "running",
            workspace_storage: "ephemeral",
          }),
          (_input, init) =>
            jsonResponse({
              results: JSON.parse(String(init?.body)).files.map(
                (file: { path: string }) => ({ path: file.path, status: "written", error: null }),
              ),
            }),
          commandResponse([{ type: "exit", exitCode: 0 }]),
          ...(timeoutSeconds <= 55
            ? [commandResponse([{ type: "stdout", data: "done" }, { type: "exit", exitCode: 0 }])]
            : [
              backgroundCommandResponse("running", "", null),
              ...(timeoutSeconds === 300
                ? [backgroundCommandResponse("running", "partial", null)]
                : []),
              backgroundCommandResponse("completed", "done"),
            ]),
          textResponse(""),
        ]);
        const result = await getSkillScriptExecutor().execute({
          scriptPath: "scripts/run.sh",
          scriptContent: "echo done",
          timeoutMs: timeoutSeconds * 1000,
        });
        assertEquals(result, { stdout: "done", stderr: "", exitCode: 0 });
        assertEquals(JSON.parse(String(fetchCalls[3]!.init?.body)).timeout_seconds, timeoutSeconds);
        assertEquals(
          fetchCalls[3]!.url.endsWith(timeoutSeconds <= 55 ? "/commands/run" : "/commands"),
          true,
        );
      });
    }

    for (const flag of ["stdout_truncated", "stderr_truncated"]) {
      for (const status of ["completed", "pending", "running"]) {
        for (const cancellationFails of status === "completed" ? [false] : [false, true]) {
          it(`reports ${status} background ${flag} as an output-limit failure, cancellationFails=${cancellationFails}`, async () => {
            setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");
            setEnv("VERYFRONT_API_URL", "https://api.test.com");
            const truncated = await backgroundCommandResponse(
              status,
              "partial",
              status === "completed" ? 0 : null,
            ).json();
            truncated[flag] = true;
            truncated.stderr = "partial error";
            mockFetch([
              jsonResponse({
                id: "truncated-script",
                endpoint: "https://sb.test",
                status: "running",
                workspace_storage: "ephemeral",
              }),
              (_input, init) =>
                jsonResponse({
                  results: JSON.parse(String(init?.body)).files.map(
                    (file: { path: string }) => ({
                      path: file.path,
                      status: "written",
                      error: null,
                    }),
                  ),
                }),
              commandResponse([{ type: "exit", exitCode: 0 }]),
              backgroundCommandResponse("running", "", null),
              jsonResponse(truncated),
              ...(status !== "completed"
                ? [
                  cancellationFails
                    ? textResponse("cancel failed", 503)
                    : backgroundCommandResponse("canceled", "", null),
                ]
                : []),
              textResponse(""),
            ]);
            const result = await getSkillScriptExecutor().execute({
              scriptPath: "run.sh",
              scriptContent: "echo partial",
              timeoutMs: 60_000,
            });
            assertEquals(result.stdout, "partial");
            assertEquals(result.exitCode, 125);
            assertStringIncludes(result.stderr, "truncated");
            assertStringIncludes(result.stderr, "partial error");
            if (status !== "completed") {
              assertEquals(fetchCalls[5]!.url.endsWith("/commands/script-command/cancel"), true);
            }
            assertEquals(fetchCalls.at(-1)?.init?.method, "DELETE");
          });
        }
      }
    }

    it("preserves output-limit classification while cancellation stalls past the script deadline", async () => {
      setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      using time = new FakeTime();
      const output = await backgroundCommandResponse("running", "partial", null).json();
      output.stdout_truncated = true;
      let reportCleanup!: () => void;
      const cleanupStarted = new Promise<void>((resolve) => reportCleanup = resolve);
      let cancellationSignal: AbortSignal | null | undefined;
      mockFetch([
        jsonResponse({
          id: "truncation-deadline",
          endpoint: "https://sb.test",
          status: "running",
          workspace_storage: "ephemeral",
          ttl_mode: "default",
        }),
        (_input, init) =>
          jsonResponse({
            results: JSON.parse(String(init?.body)).files.map((file: { path: string }) => ({
              path: file.path,
              status: "written",
              error: null,
            })),
          }),
        commandResponse([{ type: "exit", exitCode: 0 }]),
        backgroundCommandResponse("running", "", null),
        jsonResponse(output),
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            cancellationSignal = init?.signal;
            cancellationSignal?.addEventListener("abort", () =>
              reject(new Error("cancellation aborted")), { once: true });
            reportCleanup();
          }),
        textResponse(""),
      ]);
      const execution = getSkillScriptExecutor().execute({
        scriptPath: "run.sh",
        scriptContent: "echo partial",
        timeoutMs: 60_000,
      });
      await cleanupStarted;
      time.tick(60_000);
      const result = await execution;
      assertEquals(result.exitCode, 125);
      assertEquals(result.stdout, "partial");
      assertEquals(cancellationSignal?.aborted, true);
      assertEquals(fetchCalls.at(-1)?.init?.method, "DELETE");
    });

    for (
      const [status, elapsedMs, timedOut] of [
        ["canceled", 60_000, true],
        ["canceled", 1_000, false],
        ["completed", 60_000, false],
        ["failed", 60_000, false],
      ] as const
    ) {
      it(`classifies ${status} without an exit code at ${elapsedMs}ms`, async () => {
        setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");
        setEnv("VERYFRONT_API_URL", "https://api.test.com");
        let elapsed = 0;
        const originalClock = Object.getOwnPropertyDescriptor(Performance.prototype, "now");
        Object.defineProperty(Performance.prototype, "now", {
          configurable: true,
          value: () => elapsed,
        });
        try {
          mockFetch([
            jsonResponse({
              id: "deadline-race",
              endpoint: "https://sandbox.example.com",
              status: "running",
              workspace_storage: "ephemeral",
            }),
            (_input, init) =>
              jsonResponse({
                results: JSON.parse(String(init?.body)).files.map((file: { path: string }) => ({
                  path: file.path,
                  status: "written",
                  error: null,
                })),
              }),
            commandResponse([{ type: "exit", exitCode: 0 }]),
            backgroundCommandResponse("running", "", null),
            () => {
              // The response arrives at the deadline before the timer callback runs.
              elapsed = elapsedMs;
              return backgroundCommandResponse(status, "partial", null);
            },
            textResponse(""),
          ]);
          const execute = () =>
            getSkillScriptExecutor().execute({
              scriptPath: "scripts/run.sh",
              scriptContent: "sleep 60",
              timeoutMs: 60_000,
            });
          if (timedOut) {
            const result = await execute();
            assertEquals(result.exitCode, 124);
            assertStringIncludes(result.stderr, "60000ms");
          } else {
            await assertRejects(execute, Error, "did not report an exit code");
          }
          assertEquals(fetchCalls.at(-1)!.init?.method, "DELETE");
        } finally {
          if (originalClock) Object.defineProperty(Performance.prototype, "now", originalClock);
          else Reflect.deleteProperty(Performance.prototype, "now");
        }
      });
    }

    for (const timeoutSeconds of [60, 300]) {
      it(`waits for the configured ${timeoutSeconds}-second background deadline and cancels`, async () => {
        setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");
        setEnv("VERYFRONT_API_URL", "https://api.test.com");
        using time = new FakeTime();
        let reportOutputRead!: () => void;
        const outputRead = new Promise<void>((resolve) => reportOutputRead = resolve);
        const pending = pendingErrorCommandResponse(new Error("background command canceled"));
        mockFetch([
          jsonResponse({
            id: "background-timeout",
            endpoint: "https://sandbox.example.com",
            status: "running",
            workspace_storage: "ephemeral",
          }),
          (_input, init) =>
            jsonResponse({
              results: JSON.parse(String(init?.body)).files.map(
                (file: { path: string }) => ({ path: file.path, status: "written", error: null }),
              ),
            }),
          commandResponse([{ type: "exit", exitCode: 0 }]),
          backgroundCommandResponse("running", "", null),
          () => {
            reportOutputRead();
            return pending.response;
          },
          backgroundCommandResponse("canceled", "", null),
          textResponse(""),
        ]);
        let settled = false;
        const execution = getSkillScriptExecutor().execute({
          scriptPath: "scripts/run.sh",
          scriptContent: "sleep 300",
          timeoutMs: timeoutSeconds * 1000,
        }).then((result) => {
          settled = true;
          return result;
        });
        await outputRead;
        time.tick(55_000);
        await Promise.resolve();
        assertEquals(
          settled,
          false,
          "the synchronous command limit must not end background execution",
        );
        time.tick(timeoutSeconds * 1000 - 55_000);
        const result = await execution;
        assertEquals(result.exitCode, 124);
        assertStringIncludes(result.stderr, `${timeoutSeconds * 1000}ms`);
        assertEquals(fetchCalls[5]!.url.endsWith("/commands/script-command/cancel"), true);
        assertEquals(fetchCalls[6]!.init?.method, "DELETE");
        pending.reject();
        await Promise.resolve();
      });
    }

    for (const stalled of ["cancel", "delete"] as const) {
      it(`bounds stalled ${stalled} cleanup after the background script deadline`, async () => {
        setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");
        setEnv("VERYFRONT_API_URL", "https://api.test.com");
        const nativeSetTimeout = globalThis.setTimeout;
        const nativeClearTimeout = globalThis.clearTimeout;
        let guardTimer: ReturnType<typeof setTimeout> | undefined;
        using time = new FakeTime();
        const pending = pendingErrorCommandResponse(new Error("output request canceled"));
        let reportRead!: () => void;
        const read = new Promise<void>((resolve) => reportRead = resolve);
        let reportCleanup!: () => void;
        const cleanupStarted = new Promise<void>((resolve) => reportCleanup = resolve);
        let release!: (response: Response) => void;
        const delayed = new Promise<Response>((resolve) => release = resolve);
        let cleanupSignal: AbortSignal | null | undefined;
        mockFetch([
          jsonResponse({
            id: "bounded-cleanup",
            endpoint: "https://sandbox.example.com",
            status: "running",
            workspace_storage: "ephemeral",
          }),
          (_input, init) =>
            jsonResponse({
              results: JSON.parse(String(init?.body)).files.map((file: { path: string }) => ({
                path: file.path,
                status: "written",
                error: null,
              })),
            }),
          commandResponse([{ type: "exit", exitCode: 0 }]),
          backgroundCommandResponse("running", "", null),
          () => {
            reportRead();
            return pending.response;
          },
          (_input, init) => {
            if (stalled !== "cancel") return backgroundCommandResponse("canceled", "", null);
            cleanupSignal = init?.signal;
            reportCleanup();
            return delayed;
          },
          (_input, init) => {
            if (stalled !== "delete") return textResponse("");
            cleanupSignal = init?.signal;
            reportCleanup();
            return delayed;
          },
        ]);
        let settled = false;
        const execution = getSkillScriptExecutor().execute({
          scriptPath: "scripts/run.sh",
          scriptContent: "sleep 60",
          timeoutMs: 60_000,
        }).then((result) => {
          settled = true;
          return result;
        });
        try {
          await read;
          time.tick(60_000);
          await cleanupStarted;
          await time.tickAsync(2_000);
          const result = await Promise.race([
            execution,
            new Promise<null>((resolve) => {
              guardTimer = nativeSetTimeout(() => resolve(null), 1000);
            }),
          ]);
          assertEquals(settled, true, "cleanup must not extend the timeout indefinitely");
          assertEquals(result?.exitCode, 124);
          assertEquals(cleanupSignal?.aborted, true);
        } finally {
          if (guardTimer !== undefined) nativeClearTimeout(guardTimer);
          release(
            stalled === "cancel"
              ? backgroundCommandResponse("canceled", "", null)
              : textResponse(""),
          );
          pending.reject();
          await execution;
        }
      });
    }

    it("handles a late sandbox command rejection after timeout", async () => {
      setEnv("SANDBOX_AUTH_TOKEN", "sandbox-token");
      setEnv("VERYFRONT_API_URL", "https://api.test.com");
      const pendingCommand = pendingErrorCommandResponse(new Error("sandbox process killed"));
      mockFetch([
        jsonResponse({
          id: "session-timeout",
          endpoint: "https://sandbox.example.com",
          status: "running",
          workspace_storage: "ephemeral",
        }),
        (_input, init) => {
          const body = JSON.parse(String(init?.body)) as { files: Array<{ path: string }> };
          assertEquals(
            body.files.every((file) => file.path.startsWith("/workspace/.veryfront-skill-script-")),
            true,
          );
          return jsonResponse({
            results: body.files.map((file) => ({
              path: file.path,
              status: "written",
              error: null,
            })),
          });
        },
        commandResponse([{ type: "exit", exitCode: 0 }]),
        pendingCommand.response,
        commandResponse([{ type: "exit", exitCode: 0 }]),
        textResponse(""),
      ]);

      const executor = getSkillScriptExecutor();
      const result = await executor.execute({
        scriptPath: "scripts/run.sh",
        scriptContent: "sleep 10",
        timeoutMs: 1,
      });

      pendingCommand.reject();
      await Promise.resolve();

      assertEquals(result.exitCode, 124);
      assertStringIncludes(result.stderr, "timed out");
      assertEquals(fetchCalls.length, 6);
      assertStringIncludes(fetchCalls[4]!.init?.body?.toString() ?? "", "kill -9 -1");
      assertEquals(JSON.parse(String(fetchCalls[3]!.init?.body)).timeout_seconds, 1);
    });

    it("falls back to local execution without cloud credentials", () => {
      const executor = getSkillScriptExecutor();
      assertEquals(executor instanceof LocalScriptExecutor, true);
    });
  });
});
