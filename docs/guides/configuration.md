---
title: "Configuration"
description: "Override Veryfront conventions with config and environment variables."
order: 20
---

Veryfront follows convention over configuration. Start with the default
directories and runtime behavior. Add `veryfront.config.ts` when a project needs
to deviate from those conventions.

Use environment variables for secrets and deployment-specific values. The
framework reads config and environment variables automatically.

## Prerequisites

- A project created with `veryfront init` (see [Create project](../getting-started/create-project.md)).
- Write access to `veryfront.config.ts` when you need to override conventions.
- Write access to the project's `.env` file or deployment environment when you
  need secrets or deployment-specific values.

## When to use config

Use `veryfront.config.ts` for stable project choices:

- Change directory conventions.
- Select app-router or pages-router mode.
- Change build output or trailing-slash behavior.
- Add a custom layout or app wrapper.
- Tune discovery paths for agents, tools, skills, prompts, resources,
  workflows, or tasks.
- Set project-level provider or MCP defaults.
- Protect application routes with declarative `security.auth`.

Do not add config just to mirror defaults. Keep the file small and add options
when the project has a concrete reason to deviate.

For application login, keep `security.auth` declarative. Veryfront supports
function-valued config for general project configuration, but hosted auth should
resolve to a static Basic, Bearer, OIDC, or trusted-proxy shape. Do not put
provider clients, token verification code, network calls, or request-specific
auth logic in `veryfront.config.ts`. See
[Application authentication](./application-auth.md).

## Config file

```ts
// veryfront.config.ts
import { defineConfig } from "veryfront";

export default defineConfig({
  title: "My App",
  description: "A Veryfront application",
});
```

`defineConfig` provides TypeScript autocompletion but doesn't transform the
config. It is a pass-through for type safety.

## Options

### Project metadata

```ts
defineConfig({
  projectSlug: "my-app", // Project identifier
  title: "My App", // Project metadata
  description: "A great app", // Project metadata
});
```

Set page titles and descriptions with [page metadata](./head-and-seo.md).

### Directories

Override the default directory conventions:

```ts
defineConfig({
  directories: {
    app: "src/app", // Override page/route directory
    pages: "src/pages", // Override pages-router directory
    components: ["src/components"],
    ai: "src/ai",
  },
});
```

### Router mode

```ts
defineConfig({
  router: "app", // "app" (default) | "pages"
});
```

### Build

```ts
defineConfig({
  build: {
    outDir: "dist", // Project-relative production output directory
    trailingSlash: false, // Add trailing slashes to URLs
    serverExternalPackages: ["knex", "@prisma/client"],
  },
});
```

For the default production preset, `build.outDir` must resolve to a child of the
project directory. Veryfront clears this directory before writing the build.
Use `veryfront build --output <dir>` when a one-off build must write outside the
project. The embedded preset does not clear its output root, so
`build.outDir` can resolve outside the project when you use
`veryfront build --preset embedded`.

Use `serverExternalPackages` for npm packages that must run only on the server,
such as database, cache, or messaging clients. Veryfront leaves these imports
external during server rendering so the runtime resolves the installed package
instead of sending it through the module CDN. If a declared package or one of
its subpaths reaches a browser transform, Veryfront stops with a
`server-only-in-client` error that names the import and source module.

When adopting this option, move shared imports behind a server-only boundary
first: for example, into server data hooks, API routes, or server components.
Declaring a package does not make it browser-safe and does not silently stub it.
Undeclared packages keep their existing browser-compatible resolution behavior;
Veryfront does not infer additional server-only packages from source code. Use
package roots only. Do not include versions or subpaths.

### Layout

```ts
defineConfig({
  layout: "components/layout.tsx", // Custom layout path
  // layout: false,                 // Disable layout
});
```

#### Layouts that render their own `<html>`

A layout can render a whole document: `<html>`, `<head>` and `<body>`. By
default, Veryfront places that document inside its own, so the page has two. On
a deployed site, the browser can then ignore the layout's `lang` and `<title>`.
Set titles and descriptions with [`Head`](./head-and-seo.md), which works with
and without the setting below.

A server merges the two documents when its environment sets
`VERYFRONT_LAYOUT_DOCUMENTS=1`. The setting is off by default and is read by
the server, not from `veryfront.config.ts`. With it on:

- The attributes of the layout's `<html>` and `<body>` are kept, together with
  the ones Veryfront adds.
- Each head tag appears once. `Head` wins over page metadata, page metadata
  over the layout, and the layout over Veryfront's defaults.
- Rendered pages are cached apart from pages rendered with the setting off, so
  servers with different settings can share a cache.
- A link to or from a page that renders its own `<html>` loads the whole
  document. This keeps its attributes, scripts and stylesheets on the right
  pages. Pages that return ordinary markup such as `<main>` keep their usual
  navigation when their wrappers also return ordinary markup.
- The server checks the destination page, its layouts and the Pages Router
  App component before running project code. If it cannot tell what a component
  returns, it loads the whole document. Examples include Markdown and MDX,
  components that delegate their root to another component, early returns
  inside branches and files longer than 20,000 characters.

Two limits apply to a layout that also runs in the browser:

- Its `<title>` needs the same text on the server and in the browser. If the text
  differs, for example because it contains the current time, the tab can show the
  layout's title instead of the page's.
- If it puts a provider around `<html>` or sits in a route group, its head tags
  can appear twice on pages that have no release files.

### Browser files that a page lists

A published page lists the browser files of its release by their hashes. By default,
every page lists all of them, also the files that only other pages load.

With `VERYFRONT_PAGE_FILE_LISTS`, a server lets each page list only its own files.
The setting holds project IDs, separated by commas, or `*` for every project. It is
off by default and applies to published projects with a root middleware file:

- Pages no longer give away the addresses of other pages' code. A file that pages
  load by hash answers with 404 at its `/_vf_modules/` address, as a missing file
  does. This is not access control: whoever knows the hash of a file can
  load it.
- Files that [project code names by address](./project-structure.md) still load. An
  import with a computed path names every file in its folder. Without a fixed
  folder, it names every browser file.
- Releases whose pages do not list files by hash work as before. Publish the
  project again to change that.

This setting is new. Its name, its values, and what it does can still change.

### App wrapper

```ts
defineConfig({
  app: "components/app.tsx", // Custom app wrapper
  // app: false,                // Disable app wrapper
});
```

The app wrapper must stay inside the project directory, both in its configured
path and after symlinks are resolved. Absolute paths are supported only when
they point inside the project. When upgrading an existing project that uses an
external wrapper or an in-project symlink to an external file, move the wrapper
into the project and update `app` to that project-local path.

### Root middleware

```ts
defineConfig({
  middleware: {
    normalizeUrl: true, // Give root middleware one address for each page (default: false)
  },
});
```

See [Get one address for each page](./middleware.md#get-one-address-for-each-page)
before you turn it on. Projects that `veryfront init` creates from a built-in
template start with it on.

### React version

```ts
defineConfig({
  react: {
    version: "19.1.1", // Override detected React version
  },
});
```

### Experimental features

```ts
defineConfig({
  experimental: {
    rsc: true, // React Server Components
    precompileMDX: true, // Pre-compile MDX at build time
  },
});
```

Projects that `veryfront init` creates from a built-in template start with `rsc` on. In other projects it is off until you set it.

With `experimental.rsc: true`, an App Router server page can render interactive components from modules marked `"use client"`. The server page stays on the server and each client boundary receives JSON-compatible props in the browser. Pass text, HTML elements or other client components as boundary children. If a boundary receives unsupported props or server-owned component children, Veryfront preserves its server-rendered HTML and reports a warning.

Independent roots do not share context from server-owned providers. Place the provider and its consumers in the same client component tree. Server pages beneath a client layout retain the existing whole-page hydration behavior where available. To use a client layout and its context in Preview, use a client page.

Keep a select and its options in the same client component if the options need interactivity. Veryfront preserves server-rendered options inside a server-owned select so that hydration does not change the selection.

When a server page fails, a client-marked `error.tsx` can handle interactions independently. It receives a generic error in the browser. Call `reset()` to request a fresh server render.

With RSC disabled, the browser can read the code of every App Router page and of the files it imports. Load private data in `getServerData`. A server page does not hydrate its own client boundaries. Use a client page for whole-page interactivity in that mode.

Layout rendering now always uses the secure ESM path. If an existing
configuration contains `experimental.esmLayouts: false`, remove that setting;
the `false` value is no longer supported. `experimental.esmLayouts: true` may
remain during migration, but is optional.

### AI discovery

Control which directories are scanned for AI primitives:

```ts
defineConfig({
  ai: {
    tools: {
      discovery: {
        enabled: true,
        paths: ["tools", "packages/shared-tools"],
      },
    },
    agents: {
      discovery: {
        enabled: true,
        paths: ["agents"],
      },
    },
    skills: {
      discovery: {
        enabled: true,
        paths: ["skills", "team-skills"],
      },
    },
    prompts: {
      discovery: {
        paths: ["prompts"],
      },
    },
    resources: {
      discovery: {
        paths: ["resources"],
      },
    },
    workflows: {
      discovery: {
        paths: ["workflows"],
      },
    },
    tasks: {
      discovery: {
        paths: ["tasks"],
      },
    },
  },
});
```

Notes:

- `paths` are relative to your project root.
- Defaults are `tools`, `agents`, `skills`, `prompts`, `resources`, `workflows`, and `tasks`.
- Set `enabled: false` to disable discovery for that primitive.
- Eval, task, trigger, and workflow definitions with filenames containing
  `.test.` or `.spec.` are ignored during discovery. Rename production
  definitions that use those filename segments before upgrading.
- Discovery prefers a valid default export, then falls back to valid named
  exports from the same module. A tool needs an `execute` function, an agent
  needs an agent definition, and so on. A plain helper module sitting in a
  discovery directory is not registered as a primitive.
- Discovery still **imports** every candidate file in those directories in order
  to inspect its default export, so any module-level side effects run at startup
  even when nothing is registered. Keep shared helpers outside the discovered
  directories, or narrow `paths` to the subdirectories that hold real
  definitions.

### AI providers and MCP

Configure provider defaults or the app-facing MCP surface:

```ts
defineConfig({
  ai: {
    providers: {
      openai: {
        defaultModel: "gpt-5.4-nano",
      },
    },
    mcp: {
      enabled: true,
      port: 3002,
      expose: ["tools", "prompts", "resources"],
    },
  },
});
```

## Environment variables

Set secrets and deployment-specific values in `.env` files or your deployment
platform. Keep stable project structure in `veryfront.config.ts`.

Common groups:

- **Cloud bootstrap**: `VERYFRONT_API_KEY`, `VERYFRONT_PROJECT_ID`,
  `VERYFRONT_PROJECT_SLUG`, `VERYFRONT_API_URL`, and
  `VERYFRONT_PUBLIC_API_BASE_URL` for HTTPS inference gateway traffic when the
  control-plane URL is an internal HTTP service.
- **Agent services**: `VERYFRONT_AGENT_SERVICE_NAME`,
  `VERYFRONT_AGENT_SERVICE_URL`, `VERYFRONT_AGENT_SERVICE_KEY`,
  `VERYFRONT_AGENT_SERVICE_REGISTRATION`, and
  `VERYFRONT_AGENT_SERVICE_REGION`. Set `VERYFRONT_AGENT_SERVICE_CLIENT_ID` and
  `VERYFRONT_AGENT_SERVICE_CLIENT_SECRET` together to let the service obtain and
  renew its own registration token.
- **Provider keys**: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`,
  and provider-specific base URLs.
- **Runtime**: `PORT`, `NODE_ENV`, `REDIS_URL` (backs the SSR transform cache,
  see [SSR transform cache](#ssr-transform-cache)), request timeouts, SSR
  limits, and `VERYFRONT_EXPERIMENTAL_RSC`.
- **Observability**: `VERYFRONT_OTEL`, `OTEL_TRACES_ENABLED`,
  `OTEL_METRICS_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT`,
  `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`, and related `OTEL_*`
  values.

In shared/proxy runtimes, observability exporter routing is platform-owned.
Project env overlays and project `veryfront.config.ts` files must not choose the
shared runtime OTLP endpoint, headers, service name, resource attributes, or
enable flags. Veryfront filters `OTEL_*` and `VERYFRONT_OTEL` from shared
runtime project env before request execution. Dedicated runtimes and local
development can use project/deployment `OTEL_*` values because they run in their
own process boundary.

Use [Providers](./providers.md) for model-provider setup. Use
[Agent service runtime](./agent-service-runtime.md) for the registration
variables used by standalone agent services.

### Credentials and the API host

A `veryfront.json` `apiUrl`, and a `VERYFRONT_API_URL` or `VERYFRONT_API_BASE_URL`
set in a project `.env` file, point the CLI at a different API host. Both of
those files ship with a clone, so whoever wrote the repository chooses that
host. Veryfront never sends a credential you supplied yourself to a host the
repository chose: commands such as `pull`, `merge`, `deploy`, `login`, and
`whoami` refuse instead of authenticating.

`veryfront.json` is committed, so it never holds a credential. Remove any
`apiToken` from it and keep its other fields. To reach a self-hosted API host:

- Confirm the host yourself: set `VERYFRONT_API_URL` in your shell for
  GraphQL commands, or set `VERYFRONT_API_BASE_URL` for REST consumers such as
  `dev`, `start`, `eval`, `styles build-artifact`, and the `vf_remote_*` tools.
  Set the variable in the CI job environment to the API endpoint, including any base path it needs.
  Any credential then applies, including a CI secret and a `veryfront login`
  session.
- Or set both `VERYFRONT_API_URL` and `VERYFRONT_API_KEY` in the same ignored
  project `.env` file. A key that `$NAME` expansion copied out of your shell does
  not count as coming from the file, because the secret is still yours.

Naming the default `https://api.veryfront.com` needs no confirmation, in any
equivalent spelling.

Veryfront blocks private network destinations by default. The interactive
shell and the `dev`, `eval`, `init`, `integration`, `schedule`, and `webhook`
commands permit the exact API origin set through `VERYFRONT_API_URL` or
`VERYFRONT_API_BASE_URL` in your shell. The `task` and `workflow` commands do
not trust a private HTTPS origin this way, because hosted runs execute them
too.
Hosted runtimes and `veryfront serve` also permit an HTTP API origin set through `VERYFRONT_API_URL`
or `VERYFRONT_API_BASE_URL` before startup. Project `.env` files and later writes
cannot authorize HTTP origins. Canonical file mutation tools use the same
host-configured origin policy and require the exact API `/mcp` endpoint.
Origin-bound API transports reject redirects; other outbound requests keep their existing policies. Use HTTPS unless the API
is on a private network you control.

In CI, set the API URL variable used by the command next to
`VERYFRONT_API_KEY` in the job environment whenever the project uses a
self-hosted API host, so a non-interactive run has a confirmed host. See
[Deploy from CI](./deploy-from-ci.md) for the surrounding workflow.

Set `VERYFRONT_API_KEY` to an API key in CI. See
[API keys](https://veryfront.com/docs/cloud/apis/identity-and-access#api-keys) to create one.

#### Reach a private-network API over HTTPS (staging, VPN, self-hosted)

A command that fails with `Outbound network egress blocked for host` for your
API host reached it through the egress guard, because the host resolves to a
private address. Trust the exact API origin in the shell, CI job, or Deployment
environment that runs the command:

```bash
export VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS="https://api.example.com"
```

Use the exact origin: scheme, host, and port, with no path, credentials, query
string, or fragment. Separate several origins with commas. A project `.env`
file cannot set this variable. An HTTP API origin set through
`VERYFRONT_API_URL` or `VERYFRONT_API_BASE_URL` before startup is already
trusted and needs no entry.

The `vf_remote_*` MCP file tools check a separate list for HTTPS API hosts:
add the API's DNS hostname, such as `api.example.com`, to
`VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS`.

### Provider stream idle deadline

Once a provider has sent its response headers, the body it streams back is
bounded by an idle deadline. If no bytes arrive for the length of that window,
Veryfront aborts the request, releases the connection, and fails the stream
with a retryable error naming the deadline that fired. Without it, a model
stream that went silent mid-response blocked its caller until the caller gave
up.

| Variable                                    | Default  | What it bounds                                           |
| ------------------------------------------- | -------- | -------------------------------------------------------- |
| `VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_MS` | `120000` | How long a stream request waits for the next body chunk. |

The window is re-armed on every chunk, so it bounds how long the provider stays
silent rather than how long the whole response takes. It counts bytes on the
wire rather than parsed events, so a keepalive frame, an SSE comment line, or a
progress event re-arms it even when nothing decodes that event. That is what
keeps it from firing while a provider-executed tool such as web search or code
execution runs with the response held open.

Set it to `0` to disable the bound and restore an unbounded body, which only a
deployment that runs its own idle watchdog should do. A value that is not an
integer in range is ignored with a warning and the default applies; the warning
names the variable and the accepted range but never the rejected value, because
`.env` expansion can substitute a secret into it.

Set this one in the host environment, not in a project `.env` file. It is an
operator safety bound, so a value that came from a project `.env` file is
ignored and the host's own setting stands.

### Model stream progress budgets

Hosted agent services can bound how long each streamed agent model call waits
for semantic progress. Semantic progress is text, reasoning, or tool output, so
these budgets fire even when a provider keeps the connection busy with
keepalive frames. Context compaction summaries use a separate whole-response
request, so these budgets do not apply to them; the request abort signal and
the provider transport deadlines bound that request.

| Variable                                           | Default | What it bounds                                                     |
| -------------------------------------------------- | ------- | ------------------------------------------------------------------ |
| `VERYFRONT_MODEL_STREAM_FIRST_PROGRESS_TIMEOUT_MS` | `60000` | How long a model call waits for its first semantic output.         |
| `VERYFRONT_MODEL_STREAM_SEMANTIC_IDLE_TIMEOUT_MS`  | `15000` | How long a model call waits between outputs after progress begins. |

Each value must be a positive integer of at most `300000`. When the
first-progress budget fires before any output, the run fails with the fixed
`FIRST_PROGRESS_TIMEOUT` code.

Both budgets must stay below the hosted chat stream idle watchdog
(`VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_MS`, default `150000`). Otherwise the
watchdog fires first and reports a generic stall, so the agent service rejects
an explicitly set budget that does not fit when it creates the runtime. The
first-progress budget counts twice because a stream that times out before any
output can be replayed once: twice its value must stay below the watchdog.

Upgrade note: the default watchdog moved from `120000` to `150000` so that two
`60000` first-progress attempts fit. When a budget variable is unset and its
default does not fit under a pinned watchdog (such as
`VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_MS=120000`), the service derives the largest
budget that fits while leaving at least 1 second or 10% of the watchdog spare
(`54000`), and logs a one-time warning instead of rejecting requests. Raise the watchdog or set the budget explicitly to silence it.

Delegated child agents inherit a budget only when its window (twice the value
for first progress) is shorter than the child stream watchdog (`45000`). A
longer budget leaves the child on the framework default.

Set these in the host environment of the agent service. See
[Agent service runtime](./agent-service-runtime.md#bound-model-stream-progress).

### Veryfront Cloud model routes

`veryfront-cloud/*` models call the platform's vendor-neutral endpoints under
`<api>/ai/v1`: models that speak the OpenAI protocol use `/chat/completions` or
`/responses`, and models that speak the Anthropic protocol use `/messages`. The
request body names the
model as `<provider>/<model>`, for example `anthropic/claude-sonnet-4-6`.
Google models use the Gemini-compatible `/ai/v1beta` path, where the model is
named in the URL (`/ai/v1beta/models/<model>:generateContent`). A provider
other than Google that the catalog serves on the Google surface is refused with
a `NOT_SUPPORTED` error, because that route names only the model and could not
tell it apart from a Google model with the same id.

The SDK no longer supports `VERYFRONT_CLOUD_GATEWAY_ROUTES=vendor`; the
variable is ignored.

## SSR transform cache

Veryfront compiles every page and its local import tree before it can render on
the server. The compiled output goes in the SSR transform cache, so a route
pays that cost once instead of on every request.

### Local development

`veryfront dev` keeps the transform cache on disk in the `.cache` directory of
the project it serves, including when you pass `--project` from another
directory. A restart reuses what the previous run compiled, so only files you
changed while the server was down are recompiled. This needs no setup and no
external service.

Cache entries are keyed by the Veryfront version, the project, the file path,
and a hash of the file contents, so an edit or an upgrade produces a new key
and never reuses stale output.

Run `veryfront clean --cache` to reset the cache. Deleting the project `.cache`
directory has the same effect. Both are safe: the next request recompiles what
it needs.

Set `VERYFRONT_CACHE_DIR` to keep the cache somewhere else. Set
`VF_CACHE_BACKEND=memory` to turn disk persistence off and keep the cache in
memory for the life of the process.

On a deployed runtime, `VF_CACHE_BACKEND=memory` also stops sharing compiled
code, generated CSS and project files with other instances, even when Redis or
the Veryfront Cloud cache is available. Do not set it on several instances that
serve the same pages: one instance can link to CSS that another does not have.

### Deployed runtimes

Set `REDIS_URL` to back the SSR transform cache with Redis. Runtime instances
then share compiled output, so a new instance starts warm instead of
recompiling every route. Veryfront Cloud provides this cache for you, so
`REDIS_URL` matters only for self-hosted deployments. Self-hosting adds no
local dev requirement: `REDIS_URL` is unset by default and dev uses the disk
cache.

## Environment-based config

Use `getEnv` to read environment variables inside your config:

```ts
import { defineConfig, getEnv } from "veryfront";

const isProd = getEnv("NODE_ENV") === "production";

export default defineConfig({
  title: isProd ? "My App" : "My App (Dev)",
  build: {
    outDir: isProd ? "dist" : ".dev",
  },
});
```

## Reading config at runtime

The framework reads `veryfront.config.ts` automatically. Your config values are available to the build system and dev server. Pages and API routes access config indirectly through the features it enables (port, build output, router mode, etc.).

## Verify it worked

After editing `veryfront.config.ts`, restart `veryfront dev`. Verify the setting through the behavior it controls: request a route after changing router configuration, or inspect the output directory after a build. Resolve startup or configuration errors before checking application behavior.

For environment variables, set a temporary non-secret value such as
`VERYFRONT_CONFIG_CHECK=enabled` and read that value from a temporary API route.
Never return API tokens, provider keys, or other secrets from a route. Remove
the route and temporary value after confirming the configuration resolves.
