import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { serverLogger } from "#veryfront/utils";
import {
  __registerLogRecordEmitter,
  __resetLogRecordEmitterForTests,
  type LogEntry,
} from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import {
  canPrestartProjectRunner,
  ProjectRunnerProcess,
} from "#veryfront/security/sandbox/project-runner-process.ts";
import { ProjectRunnerSpares } from "#veryfront/security/sandbox/project-runner-spares.ts";
import { buildWorkerPermissions } from "#veryfront/security/sandbox/worker-permissions.ts";
import type {
  ExecuteAppRouteRequest,
  WorkerResponse,
} from "#veryfront/security/sandbox/worker-types.ts";

function runnerIt(name: string, fn: () => void | Promise<void>): void {
  // Runner processes are started with the Deno executable.
  bddIt(name, { ignore: !isDeno }, fn);
}

/**
 * A runner command that is the same for every project, as a compiled host's
 * is. The worker inside still gets only the permissions of its own project.
 */
function projectIndependentCommand(): string[] {
  return [
    Deno.execPath(),
    "run",
    "--no-prompt",
    "--unstable-worker-options",
    "--allow-read",
    "--allow-write",
    "--allow-net",
    import.meta.resolve("#veryfront/security/sandbox/project-runner-main.ts"),
  ];
}

async function sha256(source: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function routeRequest(id: string): Promise<ExecuteAppRouteRequest> {
  const source = `
    export function GET() {
      return new Response(JSON.stringify({ pid: Deno.pid }), {
        headers: { "content-type": "application/json" },
      });
    }
  `;
  return {
    type: "execute-app-route",
    id,
    module: { source, sha256: await sha256(source) },
    modulePath: "app/api/pid/route.ts",
    method: "GET",
    request: { url: "https://project.example/api/pid", method: "GET", headers: [], body: null },
    params: {},
    projectDir: "/project",
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    applicationIdentity: null,
  };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert(Date.now() < deadline, "condition was not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("project runner spares", () => {
  runnerIt("serves a project from a runner that was started before it", async () => {
    const spares = new ProjectRunnerSpares(1, { command: projectIndependentCommand() });
    const taken: Array<ProjectRunnerProcess | null> = [];
    let worker: ProjectWorker | undefined;
    try {
      assertEquals(spares.size, 1);
      worker = new ProjectWorker({
        projectId: "spare-test",
        permissions: buildWorkerPermissions([]),
        requestTimeoutMs: 30_000,
        allowInternalEgress: false,
        runner: "process",
        runnerSpares: {
          take: (permissions) => {
            const spare = spares.take(permissions);
            taken.push(spare);
            return spare;
          },
        },
      });
      worker.start();
      const response = await worker.execute(await routeRequest("s1")) as WorkerResponse;

      assertEquals(response.type, "result");
      const body = (response as { response: { body: Uint8Array } }).response.body;
      const { pid } = JSON.parse(new TextDecoder().decode(body)) as { pid: number };
      assert(Number.isInteger(pid) && pid !== Deno.pid);
      assertEquals(taken.length, 1);
      assert(taken[0] instanceof ProjectRunnerProcess);
      // The spare that was handed out has been replaced.
      assertEquals(spares.size, 1);
    } finally {
      await worker?.shutdown();
      await spares.dispose();
    }
    assertEquals(spares.size, 0);
  });

  runnerIt("logs a spare that failed under no project", async () => {
    const entries: LogEntry[] = [];
    __registerLogRecordEmitter((entry) => entries.push(entry));
    const context = {
      logger: serverLogger.child({ project_id: "alpha" }),
      requestId: "request-alpha",
      projectId: "alpha",
    };
    const spares = runWithRequestContext(
      context,
      () =>
        new ProjectRunnerSpares(1, { command: [Deno.execPath(), "--version"], retryDelayMs: 20 }),
    );
    const failures = () =>
      entries.filter((entry) => entry.message === "A spare project runner failed");
    try {
      // The second one is started by the timer, after the first has failed.
      await until(() => failures().length >= 2);
    } finally {
      __resetLogRecordEmitterForTests();
      await spares.dispose();
    }
    assertEquals(
      entries.filter((entry) => entry.message.includes("runner")).map((entry) => entry.project_id)
        .filter((project) => project !== undefined),
      [],
    );
  });

  runnerIt("hands out a spare once, to one project", async () => {
    const spares = new ProjectRunnerSpares(1, { command: projectIndependentCommand() });
    const spare = spares.take(buildWorkerPermissions([]));
    try {
      assert(spare !== null);
      assertEquals(await spare.ready, true);
      assertThrows(
        () => spare.adopt(buildWorkerPermissions([])),
        Error,
        "adopted once",
      );
    } finally {
      spare?.terminate();
      await spare?.closed;
      await spares.dispose();
    }
  });

  runnerIt("drops a spare that fails and starts another after a delay", async () => {
    const spares = new ProjectRunnerSpares(1, {
      command: [Deno.execPath(), "eval", "Deno.exit(3)"],
      retryDelayMs: 200,
    });
    try {
      assertEquals(spares.size, 1);
      await until(() => spares.size === 0);
      // Nothing is started again until the delay has passed.
      assertEquals(spares.take(buildWorkerPermissions([])), null);
      assertEquals(spares.size, 0);
      await until(() => spares.size === 1);
    } finally {
      await spares.dispose();
    }
    assertEquals(spares.size, 0);
  });

  runnerIt("keeps no spares where a runner cannot start before its project is known", async () => {
    // Run from source, a runner's command holds its project's permissions.
    assertEquals(canPrestartProjectRunner(), false);
    const spares = new ProjectRunnerSpares(2);
    try {
      assertEquals(spares.size, 0);
      assertEquals(spares.take(buildWorkerPermissions([])), null);
    } finally {
      await spares.dispose();
    }
  });

  runnerIt("refuses to start a runner that has no permissions", () => {
    const runner = new ProjectRunnerProcess({ command: projectIndependentCommand() });
    const channel = new MessageChannel();
    try {
      assertThrows(
        () =>
          runner.postMessage({ type: "initialize-egress", controlPort: channel.port2 }, [
            channel.port2,
          ]),
        Error,
        "needs permissions",
      );
    } finally {
      runner.terminate();
      channel.port1.close();
      channel.port2.close();
    }
  });
});
