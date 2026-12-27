/**
 * Project files that report which process evaluates them.
 *
 * Each file prints its kind and its process ID when it is evaluated, and again
 * when the framework calls the function it exports. A project worker inherits
 * the standard output of the server, so one stream holds every report. A
 * worker thread has the process ID of the server, so the ID tells a thread in
 * the server from a process of its own.
 */

/** Starts every line a project file prints. */
export const MARKER_PREFIX = "project-code-marker";

export interface ProjectCodeMark {
  kind: string;
  /** `load` when the module is evaluated, `call` when its export runs. */
  phase: "load" | "call";
  pid: number;
}

/** An expression that reports `kind`. It works in any project file. */
function mark(kind: string, phase: ProjectCodeMark["phase"]): string {
  return `console.log("${MARKER_PREFIX} ${kind} ${phase} " + Deno.pid)`;
}

export function parseMarks(output: string): ProjectCodeMark[] {
  return [...output.matchAll(new RegExp(`${MARKER_PREFIX} (\\S+) (load|call) (\\d+)`, "g"))]
    .map(([, kind, phase, pid]) => ({
      kind: kind!,
      phase: phase as ProjectCodeMark["phase"],
      pid: Number(pid),
    }));
}

const component = (kind: string, body: string) =>
  `${mark(kind, "load")};
export default function Marker({ children }) {
  ${mark(kind, "call")};
  ${body}
}`;

const page = (kind: string) => component(kind, `return <main>${kind} output</main>;`);

/** Files that discovery finds, by the kind of its handler. */
export const DISCOVERED_FILES: Record<string, Record<string, string>> = {
  agent: {
    "agents/marker.ts": `import { agent } from "veryfront/agent";
${mark("agent", "load")};
export default agent({
  id: "marker",
  model: "veryfront-cloud/openai/gpt-test",
  skills: false,
  tools: { marker: true },
  system: () => {
    ${mark("agent", "call")};
    return "Call the marker tool.";
  },
});`,
  },
  tool: {
    "tools/marker.ts": `import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
${mark("tool", "load")};
export default tool({
  id: "marker",
  description: "Report the process",
  inputSchema: defineSchema((v) => v.object({}))(),
  execute: () => {
    ${mark("tool", "call")};
    return { output: "tool output" };
  },
});`,
  },
  task: {
    "tasks/marker.ts": `${mark("task", "load")};
export default {
  name: "Marker",
  run() {
    ${mark("task", "call")};
    return { output: "task output" };
  },
};`,
  },
  workflow: {
    "workflows/marker.ts": `import { step, workflow } from "veryfront/workflow";
import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
${mark("workflow", "load")};
const report = tool({
  id: "workflow-marker",
  description: "Report the process",
  inputSchema: defineSchema((v) => v.object({}))(),
  execute: () => {
    ${mark("workflow", "call")};
    return { output: "workflow output" };
  },
});
export default workflow({ id: "marker", steps: [step("report", { tool: report, input: {} })] });`,
  },
  eval: {
    "evals/marker.eval.ts": `import { datasets, evalTool, metrics } from "veryfront/eval";
${mark("eval", "load")};
export default evalTool({
  id: "eval:marker",
  name: "Marker",
  target: "tool:marker",
  dataset: datasets.inline([{ id: "one", input: {} }]),
  metrics: [metrics.judge.rubric({
    rubric: "Any answer passes.",
    judge: async () => {
      ${mark("eval", "call")};
      return { score: 1, pass: true };
    },
  })],
});`,
  },
  prompt: {
    "prompts/marker.ts": `import { prompt } from "veryfront/prompt";
${mark("prompt", "load")};
export default prompt({ id: "marker", description: "Marker", content: "Marker" });`,
  },
  resource: {
    "resources/marker.ts": `${mark("resource", "load")};
export default { description: "Marker", load: () => ({}) };`,
  },
  schedule: {
    "schedules/marker.ts": `import { schedule } from "veryfront/schedule";
${mark("schedule", "load")};
export default schedule({
  id: "marker",
  cron: "0 0 * * *",
  target: { kind: "task", id: "marker" },
});`,
  },
  webhook: {
    "webhooks/marker.ts": `import { webhook } from "veryfront/webhook";
${mark("webhook", "load")};
export default webhook({ id: "marker", target: { kind: "task", id: "marker" } });`,
  },
};

const API_ROUTE = (kind: string, signature: string) =>
  `${mark(kind, "load")};
${signature} {
  ${mark(kind, "call")};
  return Response.json({ output: "${kind} output" });
}`;

/** One project per router, plus one with middleware, which runs before every other file. */
export const PROJECTS: Record<string, Record<string, string>> = {
  "app-router": {
    "app/api/marker/route.ts": API_ROUTE("api-route", "export function GET()"),
    "app/layout.tsx": component(
      "layout",
      `return <html><body><header>layout output</header>{children}</body></html>;`,
    ),
    "app/page.tsx": page("page"),
    "app/notes/page.mdx": `export const marker = ${mark("mdx-page", "load")}

# mdx-page output
`,
    "app/not-found.tsx": page("not-found-page"),
    "app/broken/page.tsx": `export default function Broken() {
  throw new Error("broken");
}`,
    "app/error.tsx": page("error-page"),
    ...Object.assign({}, ...Object.values(DISCOVERED_FILES)),
  },
  "pages-router": {
    "pages/api/marker.ts": API_ROUTE("pages-api-route", "export default function handler()"),
    "pages/index.tsx": page("pages-page"),
    "pages/data.tsx": `${mark("page-data", "load")};
export function getServerData() {
  ${mark("page-data", "call")};
  return { props: { output: "page-data output" } };
}
export default function Data({ output }) {
  return <main>{output}</main>;
}`,
  },
  "middleware": {
    "middleware.ts": `${mark("middleware", "load")};
export default async function middleware(_context, next) {
  ${mark("middleware", "call")};
  return await next();
}`,
    "app/api/marker/route.ts": API_ROUTE("api-route", "export function GET()"),
  },
};
