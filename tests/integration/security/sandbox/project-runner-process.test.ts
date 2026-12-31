import "#veryfront/schemas/_test-setup.ts";
import { serverLogger } from "#veryfront/utils";
import {
  __registerLogRecordEmitter,
  __resetLogRecordEmitterForTests,
  type LogEntry,
} from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import {
  PROJECT_RUNNER_LAUNCHER_ENV,
  ProjectRunnerProcess,
} from "#veryfront/security/sandbox/project-runner-process.ts";
import { buildWorkerPermissions } from "#veryfront/security/sandbox/worker-permissions.ts";
import type {
  ExecuteAppRouteRequest,
  WorkerResponse,
} from "#veryfront/security/sandbox/worker-types.ts";

function runnerIt(name: string, fn: () => void | Promise<void>): void {
  // Runner processes are started with the Deno executable.
  bddIt(name, { ignore: !isDeno }, fn);
}

async function sha256(source: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function routeRequest(id: string, source: string): Promise<ExecuteAppRouteRequest> {
  return {
    type: "execute-app-route",
    id,
    module: { source, sha256: await sha256(source) },
    modulePath: "app/api/echo/route.ts",
    method: "POST",
    request: {
      url: "https://project.example/api/echo",
      method: "POST",
      headers: [["content-type", "text/plain"]],
      body: new TextEncoder().encode("hello runner"),
    },
    params: {},
    projectDir: "/project",
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    applicationIdentity: null,
  };
}

function startRunnerWorker(): ProjectWorker {
  const worker = new ProjectWorker({
    projectId: "runner-test",
    permissions: buildWorkerPermissions([]),
    requestTimeoutMs: 30_000,
    allowInternalEgress: false,
    runner: "process",
  });
  worker.start();
  return worker;
}

const ECHO_ROUTE = `
  export async function POST(request) {
    const text = await request.text();
    return new Response(JSON.stringify({ text, pid: Deno.pid }), {
      status: 201,
      headers: { "content-type": "application/json", "x-runner": "process" },
    });
  }
`;

describe("project runner process", () => {
  runnerIt("reserves one socket directory and removes it with the runner", async () => {
    const runner = new ProjectRunnerProcess({ permissions: buildWorkerPermissions([]) });
    const directory = runner.reserveSocketDirectory();
    assertEquals(runner.reserveSocketDirectory(), directory);
    assert((await Deno.stat(directory)).isDirectory);

    runner.terminate();
    await runner.closed;

    await assertRejects(() => Deno.stat(directory), Deno.errors.NotFound);
    assertThrows(() => runner.reserveSocketDirectory(), Error, "stopped");
  });

  runnerIt("serves the egress broker sockets in the runner's own socket directory", async () => {
    const worker = new ProjectWorker({
      projectId: "runner-broker-dir",
      permissions: { ...buildWorkerPermissions([]), net: true },
      requestTimeoutMs: 30_000,
      allowInternalEgress: false,
      runner: "process",
    });
    worker.start();
    const internals = worker as unknown as {
      egressBroker: { config: { socketPaths: string[] } } | null;
      worker: { reserveSocketDirectory(): string };
    };
    const directory = internals.worker.reserveSocketDirectory();
    try {
      const { socketPaths } = internals.egressBroker!.config;
      assertEquals(socketPaths.length, 2);
      for (const path of socketPaths) {
        assertEquals(path.slice(0, path.lastIndexOf("/")), directory);
      }
    } finally {
      await worker.shutdown();
    }
    await assertRejects(() => Deno.stat(directory), Deno.errors.NotFound);
  });

  runnerIt("runs an API route in a process of its own", async () => {
    const worker = startRunnerWorker();
    try {
      const response = await worker.execute(await routeRequest("r1", ECHO_ROUTE)) as WorkerResponse;

      assertEquals(response.type, "result");
      const result = (response as { response: { status: number; body: Uint8Array } }).response;
      assertEquals(result.status, 201);
      const body = JSON.parse(new TextDecoder().decode(result.body));
      assertEquals(body.text, "hello runner");
      assert(Number.isInteger(body.pid) && body.pid !== Deno.pid);
    } finally {
      await worker.shutdown();
    }
  });

  runnerIt("fails the request and the worker when the runner dies", async () => {
    const worker = startRunnerWorker();
    try {
      const first = await worker.execute(await routeRequest("r2", ECHO_ROUTE));
      const body = (first as { response: { body: Uint8Array } }).response.body;
      const { pid } = JSON.parse(new TextDecoder().decode(body)) as { pid: number };
      const pending = worker.execute(
        await routeRequest("r3", "export const POST = () => new Promise(() => {});"),
      );

      const memory = worker.readRunnerMemoryBytes();
      assert(memory !== undefined && memory > 1024 * 1024);
      // What the runner took on since it connected is part of what it reports.
      const growth = worker.readRunnerMemoryGrowthBytes();
      assert(growth !== undefined && growth >= 0 && growth <= memory);
      const cpuMs = worker.readRunnerCpuMs();
      assert(cpuMs !== undefined && cpuMs > 0);

      Deno.kill(pid, "SIGKILL");

      await assertRejects(() => pending, Error, "Worker crashed");
      assertEquals(worker.status, "crashed");
    } finally {
      await worker.shutdown();
    }
  });

  runnerIt("fails when the runner does not connect", async () => {
    const failed = Promise.withResolvers<void>();
    const runner = new ProjectRunnerProcess({
      permissions: buildWorkerPermissions([]),
      command: [Deno.execPath(), "eval", "await new Promise((r) => setTimeout(r, 60000))"],
      startTimeoutMs: 300,
    });
    runner.onerror = () => failed.resolve();
    const channel = new MessageChannel();
    try {
      runner.postMessage({ type: "initialize-egress", controlPort: channel.port2 }, [
        channel.port2,
      ]);

      await failed.promise;
      assertEquals(runner.failureReason, "Project runner failed: did not connect in time");
    } finally {
      runner.terminate();
      await runner.closed;
      channel.port1.close();
    }
  });

  runnerIt("logs the end of a runner under the project that adopted it", async () => {
    const entries: LogEntry[] = [];
    __registerLogRecordEmitter((entry) => entries.push(entry));
    const inRequestOf = <T>(project: string, run: () => T): T =>
      runWithRequestContext({
        logger: serverLogger.child({ project_id: project }),
        requestId: `request-${project}`,
        projectId: project,
      }, run);
    const failed = Promise.withResolvers<void>();
    const runner = inRequestOf("alpha", () => {
      const spare = new ProjectRunnerProcess({
        command: [Deno.execPath(), "eval", "await new Promise((r) => setTimeout(r, 60000))"],
        startTimeoutMs: 300,
      });
      spare.onerror = () => failed.resolve();
      spare.prestart();
      return spare;
    });
    try {
      inRequestOf("beta", () => runner.adopt(buildWorkerPermissions([])));
      await failed.promise;
      assertEquals(
        entries.filter((entry) => entry.message.startsWith("Project runner"))
          .map((entry) => entry.project_id),
        ["beta"],
      );
    } finally {
      __resetLogRecordEmitterForTests();
      runner.terminate();
      await runner.closed;
    }
  });

  runnerIt("fails when the runner connects but never presents a token", async () => {
    const failed = Promise.withResolvers<void>();
    const silent = `
      await Deno.connect({ transport: "unix", path: Deno.args.at(-1) });
      await new Promise((r) => setTimeout(r, 60000));
    `;
    const runner = new ProjectRunnerProcess({
      permissions: buildWorkerPermissions([]),
      command: [Deno.execPath(), "eval", "--allow-all", silent],
      startTimeoutMs: 1_500,
    });
    runner.onerror = () => failed.resolve();
    const channel = new MessageChannel();
    try {
      runner.postMessage({ type: "initialize-egress", controlPort: channel.port2 }, [
        channel.port2,
      ]);

      await failed.promise;
      assertEquals(runner.failureReason, "Project runner failed: did not connect in time");
    } finally {
      runner.terminate();
      await runner.closed;
      channel.port1.close();
    }
  });

  runnerIt("stops trusting a connected runner that never reports its memory", async () => {
    const codecUrl = import.meta.resolve("#veryfront/security/sandbox/runner-frame-codec.ts");
    const quiet = `
      import { encodeRunnerFrame } from ${JSON.stringify(codecUrl)};
      const token = await new Response(Deno.stdin.readable).text();
      const connection = await Deno.connect({ transport: "unix", path: Deno.args.at(-1) });
      await connection.write(encodeRunnerFrame({ type: "hello", token }));
      await new Promise((r) => setTimeout(r, 60000));
    `;
    const runner = new ProjectRunnerProcess({
      permissions: buildWorkerPermissions([]),
      command: [Deno.execPath(), "eval", "--allow-all", quiet],
      memoryReportTimeoutMs: 300,
    });
    const channel = new MessageChannel();
    try {
      assertEquals(runner.readMemoryBytes(), undefined);
      runner.postMessage({ type: "initialize-egress", controlPort: channel.port2 }, [
        channel.port2,
      ]);

      const deadline = Date.now() + 10_000;
      let stale = false;
      while (!stale && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        try {
          runner.readMemoryBytes();
        } catch {
          stale = true;
        }
      }
      assert(stale);
    } finally {
      runner.terminate();
      await runner.closed;
      channel.port1.close();
    }
  });

  // A sandboxed runtime charges a runner for its own start-up cost: the same
  // runner image reports 123 MiB under runc and 677 MiB under gVisor's runsc
  // before it has served anything. The host therefore measures what a runner
  // has taken on since it connected, so one budget means the same under both.
  // Each case reports its last figure and then stops, so the host reads a
  // settled value.
  const MEMORY_BASELINE = 700 * 1024 * 1024;
  for (
    const [name, reports, lastBytes, growth] of [
      ["starts from the figure in its first report", [MEMORY_BASELINE], MEMORY_BASELINE, 0],
      [
        "counts what it took on beyond that figure",
        [MEMORY_BASELINE, MEMORY_BASELINE + 8 * 1024 * 1024],
        MEMORY_BASELINE + 8 * 1024 * 1024,
        8 * 1024 * 1024,
      ],
      [
        "counts memory given back as no growth",
        [MEMORY_BASELINE, MEMORY_BASELINE - 4 * 1024 * 1024],
        MEMORY_BASELINE - 4 * 1024 * 1024,
        0,
      ],
    ] as const
  ) {
    runnerIt(`measures the memory of a runner that ${name}`, async () => {
      const codecUrl = import.meta.resolve("#veryfront/security/sandbox/runner-frame-codec.ts");
      const sent = reports.map((bytes, index) => `[${bytes}, ${(index + 1) * 1000}]`).join(", ");
      const source = `
        import { encodeRunnerFrame } from ${JSON.stringify(codecUrl)};
        const token = await new Response(Deno.stdin.readable).text();
        const connection = await Deno.connect({ transport: "unix", path: Deno.args.at(-1) });
        await connection.write(encodeRunnerFrame({ type: "hello", token }));
        for (const report of [${sent}]) await connection.write(encodeRunnerFrame(report));
        await new Promise((r) => setTimeout(r, 60000));
      `;
      const runner = new ProjectRunnerProcess({
        permissions: buildWorkerPermissions([]),
        command: [Deno.execPath(), "eval", "--allow-all", source],
        // The figures are made up, so the process's real memory must not count.
        readProcessMemory: () => undefined,
      });
      const channel = new MessageChannel();
      try {
        runner.postMessage({ type: "initialize-egress", controlPort: channel.port2 }, [
          channel.port2,
        ]);

        const deadline = Date.now() + 10_000;
        while (runner.readMemoryBytes() !== lastBytes && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assertEquals(runner.readMemoryBytes(), lastBytes);
        assertEquals(runner.readMemoryGrowthBytes(), growth);
      } finally {
        runner.terminate();
        await runner.closed;
        channel.port1.close();
      }
      // A runner that has ended reports nothing to measure.
      assertEquals(runner.readMemoryGrowthBytes(), undefined);
    });
  }

  /** A runner that connects, sends one report and then runs `afterwards`. */
  async function withReportingRunner(
    options: { reportBytes: number; afterwards?: string; read?: (pid: number) => number },
    check: (runner: ProjectRunnerProcess) => void | Promise<void>,
  ): Promise<void> {
    const codecUrl = import.meta.resolve("#veryfront/security/sandbox/runner-frame-codec.ts");
    const source = `
      import { encodeRunnerFrame } from ${JSON.stringify(codecUrl)};
      const token = await new Response(Deno.stdin.readable).text();
      const connection = await Deno.connect({ transport: "unix", path: Deno.args.at(-1) });
      await connection.write(encodeRunnerFrame({ type: "hello", token }));
      await connection.write(encodeRunnerFrame([${options.reportBytes}, 1000]));
      ${options.afterwards ?? ""}
      await new Promise((r) => setTimeout(r, 60000));
    `;
    const runner = new ProjectRunnerProcess({
      permissions: buildWorkerPermissions([]),
      command: [Deno.execPath(), "eval", "--allow-all", source],
      readProcessMemory: options.read,
    });
    const channel = new MessageChannel();
    try {
      runner.postMessage({ type: "initialize-egress", controlPort: channel.port2 }, [
        channel.port2,
      ]);
      const deadline = Date.now() + 10_000;
      while (runner.readMemoryBytes() === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await check(runner);
    } finally {
      runner.terminate();
      await runner.closed;
      channel.port1.close();
    }
  }

  const MIB = 1024 * 1024;

  runnerIt("measures a runner between its reports", async () => {
    let current = 100 * MIB;
    const pids = new Set<number>();
    await withReportingRunner({
      reportBytes: 100 * MIB,
      read: (pid) => {
        pids.add(pid);
        return current;
      },
    }, (runner) => {
      assertEquals(runner.readMemoryGrowthBytes(), 0);
      // No further report arrives.
      current = 900 * MIB;
      assertEquals(runner.readMemoryBytes(), 900 * MIB);
      assertEquals(runner.readMemoryGrowthBytes(), 800 * MIB);
    });
    assertEquals(pids.size, 1);
  });

  runnerIt("keeps to a runner's reports when its memory cannot be read", async () => {
    let readable = true;
    await withReportingRunner({
      reportBytes: 100 * MIB,
      read: () => {
        if (!readable) throw new Error("unreadable");
        return 300 * MIB;
      },
    }, (runner) => {
      assertEquals(runner.readMemoryBytes(), 300 * MIB);
      readable = false;
      assertEquals(runner.readMemoryBytes(), 100 * MIB);
      assertEquals(runner.readMemoryGrowthBytes(), 0);
    });
  });

  runnerIt("charges a runner for its reports when a launcher stays as its parent", async () => {
    await withReportingRunner({
      reportBytes: 700 * MIB,
      afterwards: `await connection.write(encodeRunnerFrame([${1300 * MIB}, 2000]));`,
      // The host reads the launcher, which stays small.
      read: () => 2 * MIB,
    }, async (runner) => {
      const deadline = Date.now() + 10_000;
      while (runner.readMemoryBytes() !== 1300 * MIB && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assertEquals(runner.readMemoryBytes(), 1300 * MIB);
      assertEquals(runner.readMemoryGrowthBytes(), 600 * MIB);
    });
  });

  runnerIt("does not raise the baseline when the host handles the first report late", async () => {
    await withReportingRunner({
      reportBytes: 100 * MIB,
      // By then the runner already holds more than it reported.
      read: () => 700 * MIB,
    }, (runner) => {
      assertEquals(runner.readMemoryGrowthBytes(), 600 * MIB);
    });
  });

  bddIt("reads a process's memory from the system on Linux", {
    ignore: !isDeno || Deno.build.os !== "linux",
  }, async () => {
    // Deno lets only a process with every permission read `/proc/<pid>`, as the
    // compiled host has. The test process has fewer, so this runs in its own.
    const moduleUrl = import.meta.resolve(
      "#veryfront/security/sandbox/project-runner-process.ts",
    );
    const source = `
      const { readProcessResidentMemory } = await import(${JSON.stringify(moduleUrl)});
      const before = readProcessResidentMemory(Deno.pid);
      globalThis.held = new Uint8Array(200 * 1024 * 1024).fill(1);
      console.log(JSON.stringify([before, readProcessResidentMemory(Deno.pid)]));
      Deno.exit(0);
    `;
    const output = await new Deno.Command(Deno.execPath(), {
      args: [
        "eval",
        "--config",
        new URL("../../../../deno.json", import.meta.url).pathname,
        source,
      ],
    }).output();
    const text = new TextDecoder().decode(output.stdout);
    assert(output.success, new TextDecoder().decode(output.stderr));
    const [before, after] = JSON.parse(text.trim().split("\n").at(-1)!);
    assert(before > MIB && after - before >= 190 * MIB, `read ${text}`);
  });

  for (
    const [name, reports, reason] of [
      [
        "a usage report whose CPU time goes down",
        "[1048576, 5000], [1048576, 4000]",
        "usage report",
      ],
      ["a usage report with a missing value", "[1048576]", "usage report"],
      ["a message that is not a record", "1048576", "not a record"],
    ] as const
  ) {
    runnerIt(`stops a runner that sends ${name}`, async () => {
      const codecUrl = import.meta.resolve("#veryfront/security/sandbox/runner-frame-codec.ts");
      const source = `
        import { encodeRunnerFrame } from ${JSON.stringify(codecUrl)};
        const token = await new Response(Deno.stdin.readable).text();
        const connection = await Deno.connect({ transport: "unix", path: Deno.args.at(-1) });
        await connection.write(encodeRunnerFrame({ type: "hello", token }));
        for (const report of [${reports}]) await connection.write(encodeRunnerFrame(report));
        await new Promise((r) => setTimeout(r, 60000));
      `;
      const failed = Promise.withResolvers<void>();
      const runner = new ProjectRunnerProcess({
        permissions: buildWorkerPermissions([]),
        command: [Deno.execPath(), "eval", "--allow-all", source],
      });
      runner.onerror = () => failed.resolve();
      const channel = new MessageChannel();
      try {
        runner.postMessage({ type: "initialize-egress", controlPort: channel.port2 }, [
          channel.port2,
        ]);
        await failed.promise;
        assert(runner.failureReason?.includes(reason));
        assertEquals(runner.readCpuMs(), undefined);
      } finally {
        runner.terminate();
        await runner.closed;
        channel.port1.close();
      }
    });
  }

  runnerIt("refuses a runner that presents the wrong token", async () => {
    const failed = Promise.withResolvers<void>();
    const impostor = `
      const path = Deno.args.at(-1);
      const connection = await Deno.connect({ transport: "unix", path });
      const json = new TextEncoder().encode(JSON.stringify({ type: "hello", token: "guess" }));
      const frame = new Uint8Array(8 + json.byteLength);
      const view = new DataView(frame.buffer);
      view.setUint32(0, 4 + json.byteLength);
      view.setUint32(4, json.byteLength);
      frame.set(json, 8);
      await connection.write(frame);
      await new Promise((r) => setTimeout(r, 60000));
    `;
    const runner = new ProjectRunnerProcess({
      permissions: buildWorkerPermissions([]),
      command: [Deno.execPath(), "eval", "--allow-all", impostor],
    });
    runner.onerror = () => failed.resolve();
    const channel = new MessageChannel();
    let delivered = false;
    channel.port1.onmessage = () => delivered = true;
    try {
      runner.postMessage({ type: "initialize-egress", controlPort: channel.port2 }, [
        channel.port2,
      ]);

      await failed.promise;
      assertEquals(runner.failureReason, "Project runner failed: did not present its token");
      assertEquals(delivered, false);
    } finally {
      runner.terminate();
      await runner.closed;
      channel.port1.close();
    }
  });
  async function withLauncher(launcher: string, fn: () => Promise<void>): Promise<void> {
    const previous = Deno.env.get(PROJECT_RUNNER_LAUNCHER_ENV);
    Deno.env.set(PROJECT_RUNNER_LAUNCHER_ENV, launcher);
    try {
      await fn();
    } finally {
      if (previous === undefined) Deno.env.delete(PROJECT_RUNNER_LAUNCHER_ENV);
      else Deno.env.set(PROJECT_RUNNER_LAUNCHER_ENV, previous);
    }
  }

  async function launcherFailure(launcher: string): Promise<string | null> {
    const failed = Promise.withResolvers<void>();
    const runner = new ProjectRunnerProcess({ permissions: buildWorkerPermissions([]) });
    runner.onerror = () => failed.resolve();
    const channel = new MessageChannel();
    try {
      await withLauncher(launcher, async () => {
        runner.postMessage({ type: "initialize-egress", controlPort: channel.port2 }, [
          channel.port2,
        ]);
        await failed.promise;
      });
      return runner.failureReason;
    } finally {
      runner.terminate();
      await runner.closed;
      channel.port1.close();
    }
  }

  runnerIt("starts the runner through the configured launcher", async () => {
    const directory = await makeTempDir({ prefix: "vf-launcher-test-" });
    const launcher = `${directory}/launcher.sh`;
    const record = `${directory}/started`;
    await Deno.writeTextFile(
      launcher,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\nexec "$@"\n`,
      { mode: 0o700 },
    );
    try {
      await withLauncher(launcher, async () => {
        const worker = startRunnerWorker();
        try {
          const response = await worker.execute(await routeRequest("l1", ECHO_ROUTE));
          assertEquals((response as WorkerResponse).type, "result");
        } finally {
          await worker.shutdown();
        }
      });

      const started = (await Deno.readTextFile(record)).trim().split("\n");
      assertEquals(started[0], Deno.execPath());
      assert(started.at(-1)!.endsWith("/control.sock"));
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  });

  runnerIt("keeps the Cache API of project code in memory", async () => {
    const directory = await makeTempDir({ prefix: "vf-launcher-test-" });
    const launcher = `${directory}/launcher.sh`;
    const record = `${directory}/cache-mode`;
    await Deno.writeTextFile(
      launcher,
      `#!/bin/sh\nprintf '%s' "$DENO_CACHE_DB_MODE" > '${record}'\nexec "$@"\n`,
      { mode: 0o700 },
    );
    const route = `
      export async function POST() {
        const cache = await caches.open("runner-test");
        await cache.put("https://project.example/cached", new Response("from cache"));
        const hit = await cache.match("https://project.example/cached");
        // Deno's own Cache API is an accessor that keeps its data on disk.
        const inMemory = "value" in Object.getOwnPropertyDescriptor(globalThis, "caches");
        return new Response(inMemory ? await hit.text() : "on disk", { status: 200 });
      }
    `;
    try {
      await withLauncher(launcher, async () => {
        const worker = startRunnerWorker();
        try {
          const response = await worker.execute(await routeRequest("c1", route));
          assertEquals((response as WorkerResponse).type, "result");
          const result = (response as { response: { status: number; body: Uint8Array } })
            .response;
          assertEquals(result.status, 200);
          assertEquals(new TextDecoder().decode(result.body), "from cache");
        } finally {
          await worker.shutdown();
        }
      });

      // Should Deno's own Cache API be reached, it must not abort the runner
      // when the sandbox denies it the database on disk.
      assertEquals(await Deno.readTextFile(record), "memory");
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  });

  runnerIt("starts no runner when the configured launcher is missing", async () => {
    const directory = await makeTempDir({ prefix: "vf-launcher-test-" });
    try {
      assertEquals(
        await launcherFailure(`${directory}/absent`),
        "Project runner failed: start-up or protocol error",
      );
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  });

  runnerIt("starts no runner when the configured launcher is not an absolute path", async () => {
    assertEquals(
      await launcherFailure("launcher"),
      "Project runner failed: the configured launcher is not an absolute path",
    );
  });
});
