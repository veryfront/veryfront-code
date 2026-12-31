/**
 * Where a shared runtime runs each kind of project file.
 *
 * Every kind of file reports the process that evaluates it. A shared runtime
 * without host project execution must run a file in a process of its own or
 * answer without running it. `PROJECT_CODE` states which one applies to each
 * kind. Change the entry of a kind when its behavior changes.
 * It covers the requests in the fixture, not every address that reads a file.
 *
 * Each case runs in its own server process, because the isolation settings are
 * read once per process.
 */
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { PROVIDER_EGRESS_DENY_NET } from "../../../scripts/test/suites.ts";
import {
  DISCOVERED_FILES,
  parseMarks,
  type ProjectCodeMark,
  PROJECTS,
} from "../../_helpers/project-code-marker.ts";

type Project = "app-router" | "pages-router" | "middleware";

interface ProjectCodeCase {
  project: Project;
  /** The request that reaches the file, when it is not named after the kind. */
  request?: string;
  /**
   * `own process`: the file runs in a process other than the server.
   * `refused`: the request is answered with an error and the file never runs.
   * `not loaded`: discovery leaves the file out, so nothing evaluates it. The
   * agent and the tool of the same project show that discovery ran.
   */
  runs: "own process" | "refused" | "not loaded";
  /** Text the answer contains: the output of the file, or the reason it was refused. */
  answer?: string;
  /** The same for a server without worker isolation, which runs none of these files. */
  answerWithoutIsolation?: string;
}

const REFUSED_ROUTE = "Shared runtimes do not execute tenant API modules";

/** The answer of a server whose project processes serve API routes only. */
const REFUSED_PAGE = "This runtime runs only a project's API routes";

const REFUSED_DISCOVERY = "Remote executable discovery requires an isolated project runtime";

const PROJECT_CODE: Record<string, ProjectCodeCase> = {
  agent: {
    project: "app-router",
    runs: "own process",
    answer: "agent output",
    answerWithoutIsolation: "#initialization-error",
  },
  tool: {
    project: "app-router",
    runs: "own process",
    answer: "tool output",
    answerWithoutIsolation: REFUSED_DISCOVERY,
  },
  task: {
    project: "app-router",
    runs: "own process",
    answer: "task output",
    answerWithoutIsolation: REFUSED_DISCOVERY,
  },
  workflow: {
    project: "app-router",
    runs: "own process",
    answer: "workflow output",
    answerWithoutIsolation: REFUSED_DISCOVERY,
  },
  eval: {
    project: "app-router",
    runs: "own process",
    // This server has no API to store the report in, so the run itself fails.
    answer: '"records":1,"passed":1',
    answerWithoutIsolation: REFUSED_DISCOVERY,
  },
  prompt: { project: "app-router", runs: "own process" },
  resource: { project: "app-router", runs: "not loaded" },
  schedule: { project: "app-router", runs: "not loaded" },
  webhook: { project: "app-router", runs: "not loaded" },
  "api-route": {
    project: "app-router",
    runs: "own process",
    answer: "api-route output",
    answerWithoutIsolation: REFUSED_ROUTE,
  },
  page: {
    project: "app-router",
    runs: "refused",
    answer: REFUSED_PAGE,
    answerWithoutIsolation: REFUSED_ROUTE,
  },
  layout: {
    project: "app-router",
    request: "page",
    runs: "refused",
    answer: REFUSED_PAGE,
    answerWithoutIsolation: REFUSED_ROUTE,
  },
  "mdx-page": {
    project: "app-router",
    runs: "refused",
    answer: REFUSED_PAGE,
    answerWithoutIsolation: REFUSED_ROUTE,
  },
  "not-found-page": {
    project: "app-router",
    runs: "refused",
    answer: REFUSED_PAGE,
    answerWithoutIsolation: REFUSED_ROUTE,
  },
  "error-page": {
    project: "app-router",
    runs: "refused",
    answer: REFUSED_PAGE,
    answerWithoutIsolation: REFUSED_ROUTE,
  },
  "pages-api-route": {
    project: "pages-router",
    runs: "own process",
    answer: "pages-api-route output",
    answerWithoutIsolation: REFUSED_ROUTE,
  },
  "pages-page": {
    project: "pages-router",
    runs: "refused",
    answer: REFUSED_PAGE,
    answerWithoutIsolation: REFUSED_ROUTE,
  },
  "page-data": {
    project: "pages-router",
    runs: "refused",
    answer: REFUSED_PAGE,
    answerWithoutIsolation: REFUSED_ROUTE,
  },
  middleware: {
    project: "middleware",
    runs: "own process",
    answer: "api-route output",
    answerWithoutIsolation: "runtime for project middleware",
  },
};

/** Files that only export data: evaluating the module is all there is to see. */
const LOAD_ONLY = ["mdx-page", "prompt", "resource", "schedule", "webhook"];

/** Requests that need a description of the project, and part of the answer to each. */
const DESCRIPTION_ANSWERS = {
  "agent-list": `"id":"marker"`,
  "agent-metadata": `"id":"marker"`,
  "control-plane-list": `"id":"marker"`,
  "direct-tool": "tool output",
};

const HOST_EXECUTION = { VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1" };
const NO_ISOLATION = {};
/** Settings of the test run that would change where project code runs. */
const CLEARED = ["VERYFRONT_HOST_DEDICATED_PROJECT_ID", "WORKER_ISOLATION_PROCESS_LAUNCHER"];
const PROJECT_PROCESSES = {
  WORKER_ISOLATION_ENABLED: "1",
  WORKER_ISOLATION_API: "1",
  WORKER_ISOLATION_DATA: "1",
  WORKER_ISOLATION_SSR: "1",
  WORKER_ISOLATION_AGENTS: "1",
  WORKER_ISOLATION_MIDDLEWARE: "1",
  WORKER_ISOLATION_WORKFLOWS: "1",
  WORKER_ISOLATION_PROCESS: "1",
  // Any program that runs its arguments is a launcher.
  WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/env",
};

interface ServerRun {
  serverPid: number;
  marks: ProjectCodeMark[];
  answers: Map<string, { status?: number; body: string }>;
  log: string;
}

async function runServer(project: Project, env: Record<string, string>): Promise<ServerRun> {
  const output = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-check",
      // Other test files in this process scan node_modules; a child run
      // that re-links it can race them. Use the installed tree as is.
      "--node-modules-dir=manual",
      "--frozen",
      "--unstable-worker-options",
      "--unstable-net",
      "--allow-read",
      "--allow-write",
      "--allow-run",
      "--allow-env",
      "--allow-sys",
      "--allow-ffi",
      // A project process connects through a socket file at a new path each time,
      // which a list of allowed hosts cannot name.
      "--allow-net",
      PROVIDER_EGRESS_DENY_NET,
      new URL("./project-code-marker.fixture.ts", import.meta.url).pathname,
      project,
    ],
    env: {
      // Turn off what the test run itself may have set.
      ...Object.fromEntries(CLEARED.map((name) => [name, ""])),
      ...Object.fromEntries(
        Object.keys({ ...HOST_EXECUTION, ...PROJECT_PROCESSES }).map((name) => [name, "0"]),
      ),
      ...env,
    },
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(180_000),
  }).output();
  const stdout = new TextDecoder().decode(output.stdout);
  const log = stdout + new TextDecoder().decode(output.stderr);
  assertEquals(
    output.code,
    0,
    `child exited with code ${output.code}, signal ${output.signal}\n${log}`,
  );

  const answers: ServerRun["answers"] = new Map();
  for (const [, json] of stdout.matchAll(/^report (.*)$/gm)) {
    const { kind, ...answer } = JSON.parse(json!);
    answers.set(kind, answer);
  }
  const serverPid = Number(/^server (\d+)$/m.exec(stdout)?.[1]);
  assert(Number.isInteger(serverPid), log);
  return { serverPid, marks: parseMarks(log), answers, log };
}

function kindsOf(project: Project): string[] {
  return Object.keys(PROJECT_CODE).filter((kind) => PROJECT_CODE[kind]!.project === project);
}

function phasesOf(run: ServerRun, kind: string): string[] {
  return [...new Set(run.marks.filter((mark) => mark.kind === kind).map((mark) => mark.phase))]
    .sort();
}

function expectedPhases(kind: string): string[] {
  return LOAD_ONLY.includes(kind) ? ["load"] : ["call", "load"];
}

/** A refused run answers 200 with a failed result, and any other refusal has an error status. */
function isRefusal({ status, body }: { status?: number; body: string }): boolean {
  if (status === undefined) return false;
  return status >= 400 || (status === 200 && JSON.parse(body).success === false);
}

function assertRefuses(run: ServerRun, kind: string, text: string): void {
  const answered = run.answers.get(PROJECT_CODE[kind]!.request ?? kind);
  assert(answered && isRefusal(answered), `${kind} was not refused\n${run.log}`);
  assertStringIncludes(answered.body, text, `${kind}\n${run.log}`);
}

/** An empty list would look like a project without agents. */
function assertDescriptionRefused(run: ServerRun): void {
  for (const kind of Object.keys(DESCRIPTION_ANSWERS)) {
    const status = run.answers.get(kind)?.status;
    assert(status !== undefined && status >= 500, `${kind}: ${status}\n${run.log}`);
  }
}

function assertRunsAsStated(run: ServerRun, kind: string): void {
  const { runs, answer, request = kind } = PROJECT_CODE[kind]!;
  const message = `${kind} should be: ${runs}\n${run.log}`;
  assertEquals(phasesOf(run, kind), runs === "own process" ? expectedPhases(kind) : [], message);
  if (answer === undefined) return;
  if (runs === "refused") return assertRefuses(run, kind, answer);

  const answered = run.answers.get(request);
  assert(answered?.status !== undefined, `No answer to ${request}\n${run.log}`);
  assertStringIncludes(answered.body, answer, message);
}

/** Print failures before the batch finishes in case another test hangs. */
function serverTest(name: string, run: () => Promise<void>): void {
  it(name, { ignore: !isDeno }, async () => {
    try {
      await run();
    } catch (error) {
      console.error(error);
      throw error;
    }
  });
}

describe("where project code runs", () => {
  it("states every kind of file", { ignore: !isDeno }, async () => {
    const handlers: string[] = [];
    for await (
      const entry of Deno.readDir(new URL("../../../src/discovery/handlers", import.meta.url))
    ) {
      const kind = /^(.+)-handler\.ts$/.exec(entry.name)?.[1];
      if (kind) handlers.push(kind);
    }
    // These two read markdown and evaluate no project module.
    const evaluated = handlers.filter((kind) =>
      !["skill", "runtime-agent-markdown"].includes(kind)
    );
    assertEquals(new Set(evaluated), new Set(Object.keys(DISCOVERED_FILES)));
    for (const [kind, files] of Object.entries(DISCOVERED_FILES)) {
      assert(PROJECT_CODE[kind], `${kind} is not in PROJECT_CODE`);
      assertStringIncludes(Object.values(files).join("\n"), ` ${kind} load `);
    }

    for (const [project, files] of Object.entries(PROJECTS)) {
      const marked = parseMarks(
        Object.values(files).join("\n").replaceAll(/ " \+ Deno\.pid/g, " 0"),
      );
      const stated = new Set([...kindsOf(project as Project), "api-route"]);
      for (const { kind } of marked) assert(stated.has(kind), `${kind} is not in PROJECT_CODE`);
      for (const kind of kindsOf(project as Project)) {
        assert(marked.some((mark) => mark.kind === kind), `No file reports ${kind}`);
      }
    }
  });

  for (const project of ["app-router", "pages-router", "middleware"] as const) {
    serverTest(`never runs the ${project} project in a shared server`, async () => {
      const run = await runServer(project, PROJECT_PROCESSES);
      // The process ID also tells a worker thread of the server from a process.
      for (const mark of run.marks) {
        assertNotEquals(mark.pid, run.serverPid, `${mark.kind} ran in the server\n${run.log}`);
      }
      for (const kind of kindsOf(project)) assertRunsAsStated(run, kind);
      if (project !== "app-router") return;
      for (const [kind, answer] of Object.entries(DESCRIPTION_ANSWERS)) {
        const answered = run.answers.get(kind);
        assertEquals(answered?.status, 200, `${kind}\n${run.log}`);
        assertStringIncludes(answered!.body, answer, `${kind}\n${run.log}`);
      }
    });

    serverTest(
      `runs no file of the ${project} project in a shared server without isolation`,
      async () => {
        const run = await runServer(project, NO_ISOLATION);
        assertEquals(run.marks, [], run.log);
        for (const kind of kindsOf(project)) {
          const { answer, answerWithoutIsolation = answer } = PROJECT_CODE[kind]!;
          if (answerWithoutIsolation !== undefined) {
            assertRefuses(run, kind, answerWithoutIsolation);
          }
        }
        if (project === "app-router") {
          assertDescriptionRefused(run);
        }
      },
    );

    // Without this, a file that cannot report anything would look refused.
    serverTest(`sees the ${project} project run in a server that allows it`, async () => {
      const run = await runServer(project, HOST_EXECUTION);
      for (const kind of kindsOf(project)) {
        assertEquals(phasesOf(run, kind), expectedPhases(kind), `${kind}\n${run.log}`);
      }
      for (const mark of run.marks) assertEquals(mark.pid, run.serverPid, mark.kind);
    });
  }

  serverTest("refuses API routes when no launcher starts the project process", async () => {
    const run = await runServer("pages-router", {
      ...PROJECT_PROCESSES,
      WORKER_ISOLATION_PROCESS_LAUNCHER: "",
    });
    assertEquals(run.marks, [], run.log);
    assertRefuses(run, "pages-api-route", REFUSED_ROUTE);
  });

  serverTest(
    "refuses runs and agent lists when no launcher starts the project process",
    async () => {
      const run = await runServer("app-router", {
        ...PROJECT_PROCESSES,
        WORKER_ISOLATION_PROCESS_LAUNCHER: "",
      });
      for (const kind of ["task", "eval", "workflow"]) {
        assertEquals(phasesOf(run, kind), [], run.log);
        assertRefuses(run, kind, "WORKER_ISOLATION_PROCESS_LAUNCHER");
      }
      assertDescriptionRefused(run);
    },
  );

  // The kinds a shared server refuses can still report a process of their own.
  serverTest("sees routes, pages and page data run in a project process", async () => {
    const run = await runServer("pages-router", { ...HOST_EXECUTION, ...PROJECT_PROCESSES });
    for (const kind of kindsOf("pages-router")) {
      assertEquals(phasesOf(run, kind), expectedPhases(kind), `${kind}\n${run.log}`);
      const answered = run.answers.get(kind);
      assertEquals(answered?.status, 200, `${kind}\n${run.log}`);
      assertStringIncludes(answered!.body, `${kind} output`, `${kind}\n${run.log}`);
    }
    for (const kind of ["pages-page", "page-data"]) {
      const answer = run.answers.get(kind);
      assertEquals(answer?.status, 200, `${kind}\n${run.log}`);
      assertStringIncludes(answer!.body, `${kind} output`, `${kind}\n${run.log}`);
    }
    for (const mark of run.marks) assertNotEquals(mark.pid, run.serverPid, mark.kind);
  });
});
