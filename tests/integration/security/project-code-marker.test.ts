/**
 * Where a shared runtime runs each kind of project file.
 *
 * Every kind of file reports the process that evaluates it. A shared runtime
 * without host project execution must run a file in a process of its own or
 * answer without running it. `PROJECT_CODE` states which one applies to each
 * kind. Change the entry of a kind when its behavior changes.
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
   * `not loaded`: discovery leaves the file out, so nothing evaluates it.
   */
  runs: "own process" | "refused" | "not loaded";
  /** Text the answer contains: the output of the file, or the reason it was refused. */
  answer?: string;
}

const REFUSED_ROUTE = "Shared runtimes do not execute tenant API modules";

const PROJECT_CODE: Record<string, ProjectCodeCase> = {
  agent: { project: "app-router", runs: "own process", answer: "agent output" },
  tool: { project: "app-router", runs: "own process", answer: "tool output" },
  task: { project: "app-router", runs: "refused", answer: "Tasks cannot run" },
  workflow: { project: "app-router", runs: "refused", answer: "Workflows cannot run" },
  eval: { project: "app-router", runs: "refused", answer: "Evals cannot run" },
  prompt: { project: "app-router", runs: "not loaded" },
  resource: { project: "app-router", runs: "not loaded" },
  schedule: { project: "app-router", runs: "not loaded" },
  webhook: { project: "app-router", runs: "not loaded" },
  "api-route": { project: "app-router", runs: "refused", answer: REFUSED_ROUTE },
  page: { project: "app-router", runs: "refused", answer: REFUSED_ROUTE },
  layout: { project: "app-router", request: "page", runs: "refused", answer: REFUSED_ROUTE },
  "mdx-page": { project: "app-router", runs: "refused", answer: REFUSED_ROUTE },
  "not-found-page": { project: "app-router", runs: "refused", answer: REFUSED_ROUTE },
  "error-page": { project: "app-router", runs: "refused", answer: REFUSED_ROUTE },
  "pages-api-route": { project: "pages-router", runs: "refused", answer: REFUSED_ROUTE },
  "pages-page": { project: "pages-router", runs: "refused", answer: REFUSED_ROUTE },
  "page-data": { project: "pages-router", runs: "refused", answer: REFUSED_ROUTE },
  middleware: { project: "middleware", runs: "refused", answer: "runtime for project middleware" },
};

/** Files that only export data: evaluating the module is all there is to see. */
const LOAD_ONLY = ["mdx-page", "prompt", "resource", "schedule", "webhook"];

const HOST_EXECUTION = { VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1" };
const PROJECT_PROCESSES = {
  WORKER_ISOLATION_ENABLED: "1",
  WORKER_ISOLATION_API: "1",
  WORKER_ISOLATION_DATA: "1",
  WORKER_ISOLATION_SSR: "1",
  WORKER_ISOLATION_AGENTS: "1",
  WORKER_ISOLATION_PROCESS: "1",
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
      // An empty value turns off a setting the test run itself may have.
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
  assertEquals(output.code, 0, log);

  const answers: ServerRun["answers"] = new Map();
  for (const [, json] of stdout.matchAll(/^report (.*)$/gm)) {
    const { kind, ...answer } = JSON.parse(json!);
    answers.set(kind, answer);
  }
  const serverPid = Number(stdout.match(/^server (\d+)$/m)?.[1]);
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

function assertRunsAsStated(run: ServerRun, kind: string): void {
  const { runs, answer, request = kind } = PROJECT_CODE[kind]!;
  const message = `${kind} should be: ${runs}\n${run.log}`;
  assertEquals(phasesOf(run, kind), runs === "own process" ? expectedPhases(kind) : [], message);
  if (answer === undefined) return;

  const answered = run.answers.get(request);
  assert(answered?.status !== undefined, `No answer to ${request}\n${run.log}`);
  assertStringIncludes(answered.body, answer, message);
  assertEquals(answered.body.includes(`${kind} output`), runs === "own process", message);
}

describe("where project code runs", () => {
  it("states every kind of file", { ignore: !isDeno }, async () => {
    const handlers: string[] = [];
    for await (
      const entry of Deno.readDir(new URL("../../../src/discovery/handlers", import.meta.url))
    ) {
      const kind = entry.name.match(/^(.+)-handler\.ts$/)?.[1];
      if (kind) handlers.push(kind);
    }
    // These two read markdown and evaluate no project module.
    const evaluated = handlers.filter((kind) =>
      !["skill", "runtime-agent-markdown"].includes(kind)
    );
    assertEquals(evaluated.sort(), Object.keys(DISCOVERED_FILES).sort());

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
    it(`never runs the ${project} project in a shared server`, { ignore: !isDeno }, async () => {
      const run = await runServer(project, PROJECT_PROCESSES);
      // The process ID also tells a worker thread of the server from a process.
      for (const mark of run.marks) {
        assertNotEquals(mark.pid, run.serverPid, `${mark.kind} ran in the server\n${run.log}`);
      }
      for (const kind of kindsOf(project)) assertRunsAsStated(run, kind);
    });

    // Without this, a file that cannot report anything would look refused.
    it(`sees the ${project} project run in a server that allows it`, {
      ignore: !isDeno,
    }, async () => {
      const run = await runServer(project, HOST_EXECUTION);
      for (const kind of kindsOf(project)) {
        assertEquals(phasesOf(run, kind), expectedPhases(kind), `${kind}\n${run.log}`);
      }
      for (const mark of run.marks) assertEquals(mark.pid, run.serverPid, mark.kind);
    });
  }

  // The kinds a shared server refuses can still report a process of their own.
  it("sees routes, pages and page data run in a project process", { ignore: !isDeno }, async () => {
    const run = await runServer("pages-router", { ...HOST_EXECUTION, ...PROJECT_PROCESSES });
    for (const kind of kindsOf("pages-router")) {
      assertEquals(phasesOf(run, kind), expectedPhases(kind), `${kind}\n${run.log}`);
    }
    for (const mark of run.marks) assertNotEquals(mark.pid, run.serverPid, mark.kind);
  });
});
