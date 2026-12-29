---
title: "Project structure"
description: "Where to put routes, AI primitives, shared code, and configuration."
order: 10
---

A Veryfront project keeps routes in `app/` or `pages/`. Keep runtime primitives
at the project root: `agents/`, `tools/`, `prompts/`, `workflows/`,
`resources/`, `skills/`, `tasks/`, `schedules/`, `webhooks/`, and `evals/`.
Veryfront discovers those directories on startup.

The examples use the default app router. Set `router: "pages"` in
`veryfront.config.ts` to use the pages router.

## Prerequisites

- A project created with `veryfront init` (see [Create project](../getting-started/create-project.md)), or a blank project with `veryfront` installed (see [Installation](../getting-started/installation.md)). Veryfront discovers these directories by convention either way.
- Familiarity with how a file path maps to a route in modern React frameworks.

## Directory layout

```
my-app/
  app/                  # Pages and API routes
    layout.tsx          # Root layout (wraps all pages)
    page.tsx            # Home page (/)
    about/
      page.mdx          # /about (MDX page)
    blog/
      [slug]/
        page.tsx         # /blog/:slug (dynamic route)
    api/
      ag-ui/
        route.ts         # POST /api/ag-ui
  agents/               # AI agent definitions (auto-discovered)
    assistant.ts
  tools/                # Tool definitions (auto-discovered)
    get-weather.ts
  prompts/              # Prompt definitions (auto-discovered)
    assistant.ts
  workflows/            # Workflow definitions (auto-discovered)
    data-pipeline.ts
  resources/            # MCP resource definitions (auto-discovered)
    docs.ts
  skills/               # Skill packs (auto-discovered from SKILL.md)
    incident-response/
      SKILL.md
      references/
        runbook.md
      scripts/
        triage.sh
      assets/
        checklist.txt
  tasks/                # Background task definitions (auto-discovered)
  schedules/            # Schedule definitions (auto-discovered)
  webhooks/             # Webhook trigger definitions (auto-discovered)
  evals/                # Agent and workflow eval definitions (auto-discovered)
  components/           # Shared React components
    Header.tsx
  lib/                  # Shared utilities
    auth.ts
  content/              # App-owned content files
    posts/
      hello-world.mdx
  public/               # Static assets served as-is
    favicon.ico
  styles/               # Global stylesheets
    globals.css
  veryfront.config.ts   # Framework configuration (optional)
  package.json
  .cache/               # Generated bundles (written by the CLI, safe to delete)
  dist/                 # Build output (written by `veryfront build`)
```

## Routing directories

### `app/`

The `app/` directory contains pages, layouts, and API routes. File paths map to
URLs.

| File                       | URL           |
| -------------------------- | ------------- |
| `app/page.tsx`             | `/`           |
| `app/about/page.tsx`       | `/about`      |
| `app/blog/[slug]/page.tsx` | `/blog/:slug` |
| `app/api/users/route.ts`   | `/api/users`  |

Pages use `page.tsx` or `page.mdx`. API routes use `route.ts`. Layouts use
`layout.tsx`.

If `veryfront.config.ts` sets `router: "pages"`, use `pages/` and `pages/api/` instead.

Typical pages-router layout:

```text
pages/
  index.tsx
  about.tsx
  blog/[slug].tsx
  layout.tsx
  api/
    chat.ts
```

See [Pages and routing](./pages-and-routing.md) for route patterns, layouts,
dynamic params, and MDX.

## Auto-discovered directories

These directories are scanned automatically at startup.
For TypeScript-based primitives, valid default or named exports are registered.
For skills, immediate child directories containing `SKILL.md` are registered.

| Directory    | Purpose                           | Import                           |
| ------------ | --------------------------------- | -------------------------------- |
| `agents/`    | AI agent definitions              | `veryfront/agent`                |
| `tools/`     | Tool definitions with Zod schemas | `veryfront/tool`                 |
| `prompts/`   | Prompt templates                  | `veryfront/prompt`               |
| `workflows/` | Multi-step workflow DAGs          | `veryfront/workflow`             |
| `resources/` | MCP-exposable resources           | `veryfront/resource`             |
| `skills/`    | Skill packs advertised to agents  | Loaded with built-in skill tools |
| `tasks/`     | Background task definitions       | `veryfront/task`                 |
| `schedules/` | Scheduled trigger definitions     | `veryfront/schedule`             |
| `webhooks/`  | Webhook trigger definitions       | `veryfront/webhook`              |
| `evals/`     | Agent and workflow evaluations    | `veryfront/eval`                 |

TypeScript primitives are registered from their exported definitions. Discovery
scans `.ts` and `.tsx` files. Agents can use the filename as the ID when no
explicit ID is provided.

Agent discovery also supports `agents/assistant.md`. Use frontmatter for
metadata and the markdown body for system instructions.

For skills, the directory name is always the skill ID; a differing legacy or
display-style frontmatter `name` is treated as presentation metadata and never
changes lookup. For example, `skills/incident-response/SKILL.md` registers as
`"incident-response"`.

Verify discovery by starting the dev server after adding an agent, tool, or
workflow:

```bash
veryfront dev
```

Then open the dev dashboard or call a route that uses the primitive.
`getAgent("assistant")` should resolve after `agents/assistant.ts` exists and
the server reloads.

### Customizing discovery paths

Override the default directories in `veryfront.config.ts`:

```ts
import { defineConfig } from "veryfront";

export default defineConfig({
  directories: {
    app: "src/app",
  },
  ai: {
    tools: { discovery: { paths: ["tools"] } },
    agents: { discovery: { paths: ["agents"] } },
    skills: { discovery: { paths: ["skills", "team-skills"] } },
  },
});
```

## Convention directories

These directories are not auto-discovered. They are common project conventions.

| Directory     | Purpose                             |
| ------------- | ----------------------------------- |
| `components/` | Shared React components             |
| `lib/`        | Shared utilities and business logic |
| `content/`    | App-owned content files             |
| `public/`     | Static assets served at root path   |
| `styles/`     | Global CSS files                    |
| `middleware/` | Custom middleware functions         |

## Project path aliases

Use `@/` for a project-root-relative import. For example,
`@/components/Button` resolves to `components/Button` in the project root.

Veryfront temporarily supports legacy imports that add or remove the leading
`components/` segment during resolution. When this fallback resolves an import,
Veryfront logs a deprecation warning with the project-root-relative replacement.
Update the import to the suggested specifier before the fallback is removed.

When a page completes a module address in code, such as
`"/_vf_modules/lib/widgets/" + name + ".js"`, the matching files in that folder are
public. This also applies when a constant of the file holds the folder. A folder that
is written in a module address makes every file in it public, whatever the folder is
called. Do not put server code in it. The whole folder with its subfolders is public when
Veryfront cannot read how the code completes the address, or when a project has more than
200 different addresses of this kind. The folders `server`, `middleware` and `_private`
work only when they are written in the address itself. On published sites, `name` can
contain a `/` only if the code of the page writes it as a whole string, such as
`"tabs/main"`. Server components and data functions can use a whole address or a fixed
folder.

A folder that a call or a component passes works only for file names that the code
writes out, as in `getUrl("lib/widgets", "chart")`. For any other name, write the folder
in the address. Previews and published sites answer such a file with 404. A standalone
server can still load it if no server code uses the file:

```tsx
// Only for names in the code, such as <Widget dir="lib/widgets" name="chart" />
const Widget = ({ dir, name }) => <script type="module" src={`/_vf_modules/${dir}/${name}.js`} />;

// For every name
const Widget = ({ name }) => <script type="module" src={`/_vf_modules/lib/widgets/${name}.js`} />;
```

Keep files that only an address names in `components/`, `layouts/`, `lib/` or `src/`.
Published sites include files from other folders only when a page imports them.

When a data function chooses the file, write the folder in the address of the page
and return only the name:

```tsx
export async function getServerData() {
  return { props: { name: "chart" } };
}

export default function Page({ name }: { name: string }) {
  return <script type="module" src={`/_vf_modules/lib/widgets/${name}.js`} />;
}
```

An address that takes its folder from the data function, such as
`"/_vf_modules/" + path + ".js"`, is not completed. Without a fixed folder, keep the
list of paths in the browser code of the page and return the key. Every file that such
a list names is public, also when the page shows only some of them.

A computed import without a fixed folder, such as `import(path)`, works in previews and
on standalone servers. It loads the files that pages use and scripts that no server code
imports. If Veryfront cannot tell what the server code imports, such as a tool with its
own `import(path)`, it loads only the files that pages use. The same happens after a
restart while a file does not compile, until you fix that file. The server log names it.
Release builds do not support these imports.

On hosted servers, a computed `import()` in code that only runs in the browser, such as a
click handler in a component, does not stop the page from opening. A computed `import()` in
a data function (`getServerData`, `getStaticData`), an API route or other server code is
refused with the file and line: write the path as a string literal there.

## Generated directories

These directories hold derived output only, so deleting them is safe: the next
command regenerates whatever it needs. `dist/` is always written into the
project root. During development `.cache/` is written there too, but a
production runtime keeps it outside the project. See "Where the cache root
lives" below.

| Directory | Written by                         | Contents                                                                                                               |
| --------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `.cache/` | `veryfront dev`, `veryfront build` | Compiled page modules in `veryfront-mdx-esm/` and bundled remote dependencies in `veryfront-http-bundle/`              |
| `dist/`   | `veryfront build`                  | The build output. Production `build.outDir` stays inside the project; `-o/--output` can select an external destination |

### Where the cache root lives

The cache root is `.cache/` in the project directory during development. Under
a production runtime it is not in the project at all: when `NODE_ENV` or
`VERYFRONT_MODE` is `production` and `HOME` is set, the cache root is
`.cache/veryfront` inside the home directory instead, so a deployed project
directory that is read-only still has somewhere to write. Both roots hold the
same `veryfront-mdx-esm/` and `veryfront-http-bundle/` subdirectories.

Set `VERYFRONT_CACHE_DIR` (or `VF_CACHE_DIR`) to choose the location yourself.
It wins in both modes, so it is also how you keep generated bundles out of the
project tree during development:

```bash
VERYFRONT_CACHE_DIR=/tmp/veryfront-cache veryfront dev
```

### Keeping the cache out of version control

Both commands create a cache ignore file, such as `.cache/.gitignore`, with `*`
if it is absent. This excludes the cache contents from Git without changing your project's
ignore file. Existing cache ignore files are preserved; keep generated bundles
ignored if you replace one. `veryfront init` also ignores `.cache/`.

Deleting the cache root costs only time. The next run recompiles the pages and
refetches the remote dependencies it needs.

## Special files

| File                  | Purpose                        |
| --------------------- | ------------------------------ |
| `app/layout.tsx`      | Root layout wrapping all pages |
| `app/error.tsx`       | Error boundary for the app     |
| `app/not-found.tsx`   | Custom 404 page                |
| `veryfront.config.ts` | Framework configuration        |
| `package.json`        | Dependencies and metadata      |

## Common mistakes

- Put `agents/`, `tools/`, and the other auto-discovered directories at the
  project root. Veryfront auto-discovers them there, not inside `app/` or
  `src/`. See [Customizing discovery paths](#customizing-discovery-paths).
- Start a component that uses state, effects, or event handlers with
  `"use client"`. With React Server Components on, a component without it renders
  only on the server and its handlers never run, unless a client component
  imports it. See
  [Pages and routing](./pages-and-routing.md#client-components).
- Without an `id`, an agent, tool or prompt is named after its file in camelCase:
  `tools/get-weather.ts` registers as `getWeather`.
- Set `maxSteps` on an agent that calls many tools. Without it, the agent stops
  after 20 steps, even before it answers. See [Agents](./agents.md).
- Give each file its own ID. When two files share one, discovery keeps the
  first in alphabetical order and ignores the other.

## Verify it worked

Add a file in any auto-discovered directory and restart `veryfront dev`. For
example, add `agents/hello.ts`:

```ts
import { agent } from "veryfront/agent";

export default agent({ id: "hello", system: "Say hi." });
```

The dev server log should confirm agent registration. `getAgent("hello")`
should resolve from a route or test.
