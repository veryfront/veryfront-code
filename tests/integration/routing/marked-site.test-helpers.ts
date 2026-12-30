/** Text of a file that only the server reads. */
export const server = (name: string) => `SERVER_${name}_TEXT`;
/** Text of a file that a browser may receive. */
export const browser = (name: string) => `BROWSER_${name}_TEXT`;

const loader = (name: string, lib: string) =>
  `import { load } from "${lib}";
const table = "${server(name + "_constant")}";
export async function getServerData() {
  const rows = await load(table, "${server(name + "_data")}");
  return { props: { rows: rows.length } };
}`;
const content = (name: string, lib: string) => {
  const code = loader(name, lib).replace(/^const table = .*\n/m, "")
    .replace("load(table", "load(" + JSON.stringify(name));
  return `${code}\n\n# ${browser(name)}\n`;
};
const broken = (name: string) =>
  `export default function Broken() { const note = "${
    server(name)
  }"; throw new Error("Page " + note.length); }`;
const component = (name: string) =>
  `export default function Page() { return <p>${browser(name)}</p>; }`;

/** Files of a project that no page sends to the browser. */
const SERVER_FILES: Record<string, string> = {
  ".env": `KEY=${server("env")}`,
  ".env.local": `KEY=${server("env_local")}`,
  ".notes.md": `# ${server("hidden_notes")}`,
  ".private/plan.md": `# ${server("hidden_folder")}`,
  ".private/plan.ts": `export const plan = "${server("hidden_code")}";`,
  "lib/data.ts":
    `import { address } from "@/server/address.ts";\nexport const load = async (...values: string[]) => [address, "${
      server("lib")
    }", ...values];`,
  "lib/data.test.ts": `export const data = "${server("lib_test")}";`,
  "lib/unused.ts": `export const unused = "${server("lib_unused")}";`,
  "lib/values.json": `{"value":"${server("lib_json")}"}`,
  "lib/schema.sql": `-- ${server("lib_sql")}`,
  "src/lib/report.ts": `export const report = "${server("src_lib")}";`,
  "server/address.ts": `export const address = "${server("server_folder")}";`,
  "components/Unused.tsx": `export default () => <i>${server("component_unused")}</i>;`,
  "middleware.ts": `import { address } from "./server/address.ts";
export default async (_context, next) => { const note = "${
    server("middleware")
  }"; return address && note ? await next() : undefined; };`,
  "agents/helper.md": `---\nname: helper\ndescription: ${browser("agent_description")}\n---\n\n${
    server("agent_prompt")
  }`,
  "agents/planner.ts": `import { agent } from "veryfront/agent";
export default agent({ id: "planner", description: "Plans", system: "${server("agent_code")}" });`,
  "tools/lookup.ts": `import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
export default tool({ id: "lookup", description: "${server("tool_description")}",
  inputSchema: defineSchema((v) => v.object({ name: v.string() }))(),
  execute: async () => "${server("tool")}" });`,
  "tasks/clean.ts": `export default { name: "clean", run: async () => "${server("task")}" };`,
  "workflows/flow.ts": `import { step, workflow } from "veryfront/workflow";
export default workflow({ id: "flow", steps: [step("one", { tool: "lookup", input: { name: "${
    server("workflow")
  }" } })] });`,
  "skills/plan/SKILL.md": `---\nname: plan\ndescription: ${server("skill_description")}\n---\n\n${
    server("skill")
  }`,
  "skills/plan/scripts/run.ts": `export const run = "${server("skill_script")}";`,
  "skills/plan/references/notes.md": server("skill_reference"),
  "knowledge/notes.md": `# ${server("knowledge")}`,
  "knowledge/notes.mdx": `# ${server("knowledge_mdx")}`,
  "prompts/start.ts": `export default { id: "start", content: "${server("prompt")}" };`,
  "resources/list.ts": `export default { id: "list", load: () => "${server("resource")}" };`,
  "evals/check.eval.ts": `export default { id: "check", data: "${server("eval")}" };`,
  "schedules/daily.ts": `export default { id: "daily", note: "${server("schedule")}" };`,
  "webhooks/order.ts": `export default { id: "order", note: "${server("webhook")}" };`,
  "AGENTS.md": `# ${server("instructions")}`,
  "README.md": `# ${server("readme")}`,
  "package.json": `{"name":"site","description":"${server("package")}"}`,
  "deno.json": `{"description":"${server("deno")}"}`,
  "tsconfig.json": `{"display":"${server("tsconfig")}"}`,
  "veryfront.config.ts": `export default { title: "${server("config")}" };`,
  "globals.d.ts": `declare const text: "${server("types")}";`,
  "data/rows.csv": server("csv"),
};

const SHARED_BROWSER_FILES: Record<string, string> = {
  "public/note.txt": browser("public"),
  "components/card.snippet.mdx": `# ${browser("snippet")}`,
  "lib/picked.ts": `export const picked = "${browser("picked")}";`,
};

export const SITES: Record<"app" | "pages", Record<string, string>> = {
  pages: {
    ...SERVER_FILES,
    ...SHARED_BROWSER_FILES,
    "pages/index.tsx": `${loader("home", "../lib/data.ts")}
import Button from "../components/Button.tsx";
export default function Page() { return <main>${browser("home")}<Button /></main>; }`,
    "pages/text.mdx": content("text", "@/lib/data.ts"),
    "pages/items/[id].tsx": `${loader("item", "../../lib/data.ts")}\n${component("item")}`,
    "pages/api/orders.ts": `export default () => { const query = "${
      server("api")
    }"; return Response.json({ size: query.length }); };`,
    "pages/broken.tsx": `export async function getServerData() { const note = "${
      server("broken_page")
    }"; throw new Error("Page " + note.length); }
export default function Page() { return null; }`,
    "pages/api/broken.ts": `export default () => { const note = "${
      server("broken_api")
    }"; throw new Error("Route " + note.length); };`,
    "pages/_parts.tsx": `export default () => <i>${server("page_part")}</i>;`,
    "pages/layout.tsx": `export default ({ children }) => <div title="${
      browser("layout")
    }">{children}</div>;`,
    "layouts/Unused.tsx": `export default ({ children }) => <div title="${
      server("layout_unused")
    }">{children}</div>;`,
    "components/Button.tsx": `import { label } from "../lib/label.ts";
export default function Button() { return <button>{label}</button>; }`,
    "lib/label.ts": `export const label = "${browser("label")}";`,
  },
  app: {
    ...SERVER_FILES,
    ...SHARED_BROWSER_FILES,
    "app/layout.tsx": `import { load } from "../lib/data.ts";
export default async function Layout({ children }) { const rows = await load("${
      server("layout")
    }"); return <html><body title="${
      browser("layout")
    }" data-size={rows.length}>{children}</body></html>; }`,
    "app/page.tsx": `import { load } from "../lib/data.ts";
import Button from "../components/Button.tsx";
export default async function Home() { const rows = await load("${
      server("home_data")
    }"); return <main data-size={rows.length}>${browser("home")}<Button /></main>; }`,
    "app/client/page.tsx": `"use client";\n${loader("client", "../../lib/data.ts")}
export default function Client() { return <main>${browser("client")}</main>; }`,
    "app/text/page.mdx": content("text", "@/lib/data.ts"),
    "app/items/[id]/page.tsx": `import { load } from "../../../lib/data.ts";
export default async function Item() { const rows = await load("${
      server("item_data")
    }"); return <p data-size={rows.length}>${browser("item")}</p>; }`,
    "app/api/orders/route.ts": `export const GET = () => { const query = "${
      server("api")
    }"; return Response.json({ size: query.length }); };`,
    "app/broken/page.tsx": broken("broken_page"),
    "app/api/broken/route.ts": `export const GET = () => { const note = "${
      server("broken_api")
    }"; throw new Error("Route " + note.length); };`,
    "app/_parts/page.tsx": `export default () => <i>${server("page_part")}</i>;`,
    // These files stay closed. Pages with other names render on the server, and the
    // browser gets only their client components. The rest are no pages for it.
    "app/about.tsx": `import { subject } from "../lib/mail.ts";
import Button from "../components/Button.tsx";
export default function About() { const note = "${
      server("named_page")
    }"; return <main data-size={note.length + subject.length}><Button /></main>; }`,
    "app/mail/Welcome.tsx": `import { subject } from "../../lib/mail.ts";
export default function Welcome() { const note = "${
      server("mail_page")
    }"; return <p data-size={note.length + subject.length} />; }`,
    "app/about.test.tsx": `export default function Test() { const note = "${
      server("page_test")
    }"; return <p data-size={note.length} />; }`,
    "app/team/_parts/index.tsx": `export default function Part() { const note = "${
      server("private_part")
    }"; return <p data-size={note.length} />; }`,
    "lib/mail.ts": `export const subject = "${server("mail_lib")}";`,
    "components/Button.tsx": `"use client";\nimport { label } from "../lib/label.ts";
export default function Button() { return <button>{label}</button>; }`,
    "lib/label.ts": `export const label = "${browser("label")}";`,
  },
};
