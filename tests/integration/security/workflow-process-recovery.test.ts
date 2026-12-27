/**
 * Workflow runs of a shared runtime whose processes are killed.
 *
 * Every server is a process of its own that may not run project code. The servers share only the
 * run state in Redis. Set `WORKFLOW_EVENT_TEST_REDIS_URL` to run these tests.
 */
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { readLines } from "../../_helpers/read-lines.ts";

const REDIS_URL = isDeno ? Deno.env.get("WORKFLOW_EVENT_TEST_REDIS_URL") : undefined;
const TIMEOUT_MS = 90_000;

function it(name: string, fn: () => Promise<void>): void {
  bddIt(name, { ignore: !REDIS_URL }, fn);
}

interface Answer {
  success: boolean;
  status?: string;
  waiting_reason?: string;
  error?: string;
  result?: { before: number; after: number };
}

class Server {
  readonly #child: Deno.ChildProcess;
  readonly #input: WritableStreamDefaultWriter<Uint8Array>;
  readonly #output: Promise<void>[];
  readonly #lines: string[] = [];
  #changed = Promise.withResolvers<void>();
  #used = 0;

  constructor(project: string) {
    this.#child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-check",
        "--node-modules-dir=manual",
        "--frozen",
        "--unstable-worker-options",
        "--unstable-net",
        "--allow-all",
        new URL("./workflow-process-recovery.fixture.ts", import.meta.url).pathname,
        project,
      ],
      env: {
        REDIS_URL: REDIS_URL!,
        VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "0",
        WORKER_ISOLATION_ENABLED: "1",
        WORKER_ISOLATION_AGENTS: "1",
        WORKER_ISOLATION_WORKFLOWS: "1",
        WORKER_ISOLATION_PROCESS: "1",
        // Any program that runs its arguments is a launcher.
        WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/env",
      },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    this.#input = this.#child.stdin.getWriter();
    this.#output = [this.#child.stdout, this.#child.stderr].map((stream) => this.#read(stream));
  }

  get pid(): number {
    return this.#child.pid;
  }

  get log(): string {
    return this.#lines.join("\n");
  }

  async #read(stream: ReadableStream<Uint8Array>): Promise<void> {
    for await (const line of readLines(stream)) {
      this.#lines.push(line);
      this.#changed.resolve();
      this.#changed = Promise.withResolvers();
    }
  }

  /** Wait for a line that `pattern` matches, after the last one this found. */
  async #next(pattern: RegExp): Promise<RegExpMatchArray> {
    const { promise: late, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => reject(new Error(`No ${pattern}\n${this.log}`)), TIMEOUT_MS);
    try {
      while (true) {
        for (let index = this.#used; index < this.#lines.length; index++) {
          const match = this.#lines[index]!.match(pattern);
          if (match) {
            this.#used = index + 1;
            return match;
          }
        }
        await Promise.race([this.#changed.promise, late]);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async send(runId: string, request: Record<string, unknown>): Promise<void> {
    await this.#input.write(new TextEncoder().encode(JSON.stringify({ runId, request }) + "\n"));
  }

  async answer(): Promise<Answer> {
    return JSON.parse((await this.#next(/^answer (.*)$/))[1]!);
  }

  async execute(runId: string, request: Record<string, unknown>): Promise<Answer> {
    await this.send(runId, request);
    return await this.answer();
  }

  /** The process a step started in. */
  async stepStarted(id: string): Promise<number> {
    return Number((await this.#next(new RegExp(`step ${id} (\\d+) end`)))[1]);
  }

  /** How often a step started here. */
  starts(id: string): number {
    return this.#lines.filter((line) => line.includes(`step ${id} `)).length;
  }

  /** The processes that evaluated a project module. */
  projectProcesses(): Set<number> {
    return new Set(
      [...this.log.matchAll(/(?:module|step \w+) (\d+) end/g)].map(([, pid]) => +pid!),
    );
  }

  async kill(): Promise<void> {
    try {
      this.#child.kill("SIGKILL");
    } catch {
      // It has ended.
    }
    await this.#child.status;
    await Promise.allSettled([this.#input.close(), ...this.#output]);
  }
}

describe("workflow runs whose processes are killed", () => {
  let project: string;
  let servers: Server[];

  beforeEach(() => {
    // Run state of other tests stays out of the way.
    project = `recovery-${crypto.randomUUID()}`;
    servers = [];
  });

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.kill()));
    for (const server of servers) {
      assertEquals(server.projectProcesses().has(server.pid), false, server.log);
    }
  });

  function startServer(): Server {
    const server = new Server(project);
    servers.push(server);
    return server;
  }

  const review = { target: "workflow:review" };
  const approval = {
    ...review,
    resume: { type: "approval", node_id: "decide", approved: true, approver: "user:one" },
  };

  async function pause(server: Server): Promise<number> {
    const paused = await server.execute("run-review", review);
    assertEquals([paused.status, paused.waiting_reason], ["waiting", "approval"], server.log);
    const [runner] = [...server.projectProcesses()].slice(-1);
    assert(runner, server.log);
    return runner;
  }

  it("continue on a second server after the first one and its project process", async () => {
    const [first, second] = [startServer(), startServer()];
    const runner = await pause(first);
    Deno.kill(runner, "SIGKILL");
    await first.kill();

    const done = await second.execute("run-review", approval);
    assertEquals([done.success, done.result?.before], [true, runner], second.log);
    assertNotEquals(done.result?.after, runner);
    // The finished step did not run again.
    assertEquals([first.starts("before"), second.starts("before")], [1, 0]);
  });

  it("continue on the same server in a new project process", async () => {
    const server = startServer();
    const runner = await pause(server);
    Deno.kill(runner, "SIGKILL");

    const done = await server.execute("run-review", approval);
    assertEquals([done.success, done.result?.before], [true, runner], server.log);
    assertNotEquals(done.result?.after, runner);
    assertEquals(server.starts("before"), 1);
  });

  it("fail when the process is killed in a step, which a resume does not repeat", async () => {
    const [first, second] = [startServer(), startServer()];
    const request = { target: "workflow:interrupted" };
    await first.send("run-interrupted", request);
    Deno.kill(await first.stepStarted("effect"), "SIGKILL");
    const failed = await first.answer();
    // Nothing tells the control plane that it may start the run again.
    assertEquals([failed.success, "retryable" in failed], [false, false], first.log);
    assertStringIncludes(String(failed.error), "Project code");

    const resumed = await second.execute("run-interrupted", {
      ...request,
      resume: { type: "manual" },
    });
    assertEquals([resumed.success, resumed.error], [false, failed.error], second.log);
    assertEquals([first.starts("effect"), first.starts("next")], [1, 0]);
    assertEquals([second.starts("effect"), second.starts("next")], [0, 0], second.log);
  });
});
