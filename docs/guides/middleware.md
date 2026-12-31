---
title: "Middleware"
description: "CORS, rate limiting, logging, and custom middleware pipelines."
order: 70
---

Middleware runs before your route handler. Use it for rate limits, logging, timeouts, and auth checks. A `MiddlewarePipeline` chains middleware together and short-circuits to a `Response` when one rejects the request.

The pipeline works in both router styles. The route module wrapper changes:

- App router API routes live at `app/api/**/route.ts` and export named HTTP method handlers such as `GET` or `POST`. The handler receives the `Request` directly.
- Pages router API routes live at `pages/api/**` and export named HTTP method handlers or a `default` fallback handler. The handler receives an `APIContext` as `ctx`; use `ctx.request` when a middleware expects a `Request`.

## Prerequisites

- At least one API route in your project (see [API routes](./api-routes.md)).
- The dev server running so you can hit the routes with `curl`.

## Built-in middleware

### CORS

For App and Pages API routes, configure CORS globally.
Global `security.cors` is authoritative for CORS headers on automatic
preflight, explicit `OPTIONS`, and actual route responses. This authority applies
at the API router boundary:

```ts
// veryfront.config.ts
import { defineConfig } from "veryfront";

export default defineConfig({
  security: {
    cors: {
      origin: "https://example.com",
      methods: ["GET", "POST", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
      maxAge: 86400,
    },
  },
});
```

#### Ownership rules

Method-local `cors()` middleware runs only inside the handler that calls it.
It does not configure the framework-generated automatic `OPTIONS` response and
cannot override the global policy after route dispatch.

Use method-local `cors()` only in a lower-level pipeline whose response does
not return through the Veryfront API router, such as a custom server adapter.
Do not use it to configure CORS for an App or Pages API route.

Root middleware resumes after the route returns and can change the final wire
response after this boundary. Do not set policy-owned CORS headers in root
middleware unless it deliberately owns the final CORS policy for that request.

An explicit `OPTIONS` export is authoritative for the response status, body,
and non-CORS headers. Veryfront uses automatic preflight only when the matched
route has no executable `OPTIONS` handler. A callable default Pages route is
also authoritative for `OPTIONS` and must branch on `ctx.request.method` when
it owns multiple methods. Veryfront replaces policy-owned CORS headers on both
forms with the validated global `security.cors` policy.

An unauthenticated preflight for an auth-protected route is the exception.
Veryfront returns automatic preflight without executing the explicit handler,
so the browser can evaluate the global CORS policy before the actual request
performs application authentication.

### Rate limiting

**By default, all visitors share one quota per limiter instance.** Once they
reach the limit, every visitor receives HTTP 429 until the window resets.
For separate quotas, supply a `keyGenerator` that returns a trusted client or
account identifier.

Only enable `trustProxy` when requests always pass through a trusted proxy
that sets the client address. The limiter uses the rightmost address in
`X-Forwarded-For`, then falls back to `X-Real-IP`. Requests with neither
address share the default quota.

```ts
import { rateLimit } from "veryfront/middleware";

const limiter = rateLimit({
  maxRequests: 100, // Max requests per window
  windowMs: 60_000, // 1 minute window
  trustProxy: true, // Only behind a trusted reverse proxy
});
```

### Logging

```ts
import { logger } from "veryfront/middleware";

const log = logger({ format: "combined" }); // "combined" | "common" | "short" | "dev"
```

### Timeout

```ts
import { timeout } from "veryfront/middleware";

const timer = timeout({ timeoutMs: 30_000 }); // 30 seconds
```

## Pipeline composition

Combine middleware into a pipeline:

```ts
import { logger, MiddlewarePipeline, rateLimit, timeout } from "veryfront/middleware";

const pipeline = new MiddlewarePipeline()
  .use(rateLimit({ maxRequests: 100, windowMs: 60_000 }))
  .use(logger({ format: "short" }))
  .use(timeout({ timeoutMs: 30_000 }));
```

### Route-specific middleware

Apply middleware only to matching URL patterns:

```ts
const pipeline = new MiddlewarePipeline()
  .useFor(/^\/api\//, rateLimit({ maxRequests: 50, windowMs: 60_000 }))
  .useFor(/^\/api\/chat\//, timeout({ timeoutMs: 120_000 }));
```

### Run the pipeline

Use `handle()` to run the middleware chain and then your route handler. If a middleware short-circuits (returns a `Response`, for example a rate-limit rejection), `handle()` returns that response and your handler never runs; otherwise your handler runs as the terminal step:

```ts
// app/api/users/route.ts
const users = [{ id: "user_123", name: "Ada Lovelace" }];

export function GET(request: Request) {
  return pipeline.handle(request, () => Response.json(users));
}
```

The same pipeline runs in a pages router handler via `ctx.request`:

```ts
// pages/api/users.ts
import type { APIContext } from "veryfront";

const users = [{ id: "user_123", name: "Ada Lovelace" }];

export function GET(ctx: APIContext) {
  return pipeline.handle(ctx.request, () => ctx.json(users));
}
```

Try it with the dev server running:

```bash
curl -i http://localhost:3000/api/users
```

The response includes non-CORS headers added by the middleware that matched the
request. The API router replaces policy-owned CORS headers with the global
`security.cors` policy after the handler returns. Root middleware can
subsequently change the response, so keep CORS ownership in one layer.

> **`handle()` vs `execute()`.** `execute()` is a lower-level variant with **no terminal handler**: it returns the short-circuiting middleware's `Response`, or a synthesized **404 Not Found** when the chain passes through. It always resolves to a `Response` (never `undefined`), so `if (await pipeline.execute(request))` is always truthy; use `execute()` only when a middleware is always expected to produce the response. For the common "middleware, then my route handler" case, prefer `handle()`.

### In-memory state across requests

Middleware and route handlers created at module scope, for example a `rateLimit()` store or a module-level counter, behave differently by environment:

- **In development**, the dev server re-evaluates each route module on every request so edits hot-reload. A fresh module scope means module-level variables and default in-memory stores are re-created per request: a counter always reads back its initial value, and the default in-memory rate-limit store never accumulates across requests. To exercise threshold behavior in dev, drive the pipeline multiple times within a single request, or use an external store.
- **In production**, the compiled route module is cached per release, so module-scoped state persists across requests **within one server process and one release**. It is still **not** shared across multiple instances, and it resets on every redeploy (and under memory-pressure eviction).

For anything that must be correct across requests, instances, and deploys, such as rate limiting, counters, and sessions, use an external store (see the `RateLimitStore` interface and the Redis example in the rate-limit reference) rather than module-scoped memory.

### Cleanup callbacks

Register teardown logic that runs once per request, after the response body has
finished, been canceled, or errored:

```ts
pipeline.onTeardown(async () => {
  await flushMetrics();
});
```

`onTeardown` callbacks run for every `handle()` and `execute()` call, so a
module-scoped route pipeline fires them on each request. For streamed responses,
cleanup waits until the body reaches EOF, is canceled by the consumer, or
errors. Bodyless, locked, or already-read responses and handler or middleware
exceptions clean up before the `handle()`/`execute()` promise resolves. Callback
errors are logged and swallowed, never surfaced to the client.

For long-lived pipelines that need one-shot cleanup on shutdown rather than per
request, call `pipeline.teardown()` explicitly. Unlike the per-request run,
`teardown()` drains and discards the callbacks so they never fire again.

## Custom middleware

A middleware is a function that receives a context object and a `next` function. Access the request via `c.request`:

```ts
import type { MiddlewareHandler } from "veryfront/middleware";

const auth: MiddlewareHandler = async (c, next) => {
  const token = c.request.headers.get("authorization");
  if (!token) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Continue to the next middleware or route handler
  return next();
};
```

Add it to a pipeline:

```ts
const pipeline = new MiddlewarePipeline().use(auth);
```

## Project-wide root middleware

Add `middleware.ts`, `middleware.js`, or `middleware.mjs` at the project root to run middleware before every project route. Export one middleware function or an array of functions:

```ts
// middleware.ts
import type { MiddlewareHandler } from "veryfront/middleware";

const requireAccess: MiddlewareHandler = async (c, next) => {
  if (!c.request.headers.has("authorization")) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const response = await next();
  response?.headers.set("x-project-middleware", "applied");
  return response;
};

export default requireAccess;
```

Root middleware has the same ordering and short-circuit contract in local development, dedicated production servers, and the shared hosted runtime. The shared runtime resolves and compiles the file only after it has authenticated the project and selected its release or preview branch. Middleware receives only that request's project environment through `c.env`.

On hosted sites, `c.request.url` uses the public scheme and host, including your custom domain or Preview address. Use `new URL("/about", c.request.url)` to build a redirect that stays on the same site. API routes and page data functions receive the same public origin.

### Caching responses passed through middleware

When matching root middleware calls `next()`, downstream responses use `Cache-Control: private, no-cache`
by default. This includes files, pages, API routes and content-hashed assets.
Browsers revalidate the response before reuse, so middleware runs again.
Files keep their ETags, and a `304 Not Modified` response carries the same cache policy.
Existing `no-store` policies and `no-transform` directives still apply.
Unless the response uses `no-store`, the default replaces downstream freshness directives,
including `max-age`, `s-maxage` and `immutable`.
The server also removes downstream cache overrides such as `CDN-Cache-Control` and `Surrogate-Control`.
Content-hashed assets therefore revalidate on reuse, which adds a request through middleware.

Projects without root middleware keep their usual cache headers. The same applies
when no handler in a scoped pipeline matches the request. To set your own policy,
set `Cache-Control` on the response after `await next()`.

### Check a path with and without the final slash

A page opens at `/admin` and at `/admin/`, and middleware gets the address as the visitor wrote it. A check on a path should cover both, and everything below the path if that belongs to it:

```ts
// middleware.ts
import type { MiddlewareHandler } from "veryfront/middleware";

const protectAdmin: MiddlewareHandler = (c, next) => {
  const { pathname } = new URL(c.request.url);
  const isAdmin = pathname === "/admin" || pathname.startsWith("/admin/");
  if (isAdmin && !c.request.headers.has("authorization")) {
    return new Response("Unauthorized", { status: 401 });
  }
  return next();
};

export default protectAdmin;
```

API route params are decoded, and page params are as the visitor wrote them. Check a param in the route itself before you use it, for example to open a file.

A static `index.html` can be opened at two addresses: `public/docs/index.html` opens at `/docs` and at `/docs/index.html`. A rule for the page should cover both.

### Page data

When a visitor clicks a link, the browser can request the page's data instead of its HTML. Root middleware then gets the address of the page, for example `/guide`, with the same cookies. A rule for a page therefore also covers its data.

- If middleware redirects, the browser goes to that address and keeps the cookies from the answer.
- If middleware gives any other answer of its own, the browser loads the page and gets that answer there.
- In that case middleware runs twice for one click, so a link that works only once should end with a redirect.
- If a page can only be loaded as a document, for example because its layout runs on the server or because a new version was released since the last click, the browser does that right away, and middleware runs once.
- If a page's data can't be loaded, for example because `getServerData` throws or finds nothing, the browser loads the page instead, and middleware runs again. A link that works only once then shows the answer for a used link instead of the page's own error.
- A link to a page that this tab opened in the last five minutes can show the data that the browser kept. The browser then asks the server for new data in the background, at most every 30 seconds, and the next click uses the answer.
- Going back in the same tab opens a page with the data that the browser kept, without asking middleware. If the browser no longer has that data, middleware is asked again, so a link that works only once can then be used up.
- In a project built with `veryfront build`, a link with a hash to the page already shown only scrolls, without asking middleware. A link with another path or query asks middleware as usual.
- Middleware that changes the body of a response should check its `content-type` first, because page data is JSON.
- In a project with root middleware, page data isn't loaded before the click, so middleware only runs when a visitor opens a page.
- Counters and rate limits in middleware count requests for page data too. A click that ends in a full page load can count twice.
- Page data is `private, no-store`, so shared caches don't keep it.
- The page data addresses under `/_veryfront/` answer `403` in a project with root middleware. Write rules for the address of the page instead.
- The query parameter `__vf_page_data` is reserved for this. Don't use it in your project.

### Page code is public

A rule for a page's address protects its HTML and its data, but not the code the browser runs. That code has its own addresses, so a visitor whom the rule refuses can still load it. Treat all browser code as public, whatever your middleware checks. That includes:

- text written in a page, a layout or a component that runs in the browser
- the whole text and frontmatter of an MDX page
- values that the code holds, such as keys or internal addresses

Don't write private text or secrets in these files. Keep private content in a place that only the server reads, such as a database. Check who the visitor is, then return the content from `getServerData` or an API route:

```tsx
// pages/reports.tsx
import { type DataContext, redirect } from "veryfront";
import { getUser, loadReport } from "../server/reports.ts";

export async function getServerData({ request }: DataContext) {
  const user = await getUser(request);
  if (!user) return redirect("/login");
  return { props: { report: await loadReport(user.id) } };
}

export default function Reports({ report }: { report: string }) {
  return <article>{report}</article>;
}
```

A private MDX page can't work this way, because its text is part of its code. Store the text as Markdown on the server, and render it with `veryfront/markdown`. [Install a renderer](./chat-ui.md#install-a-semantic-renderer) to show it formatted.

To make the build refuse a server file that browser code imports by mistake, [keep the helper on the server](./data-fetching.md#keep-a-helper-on-the-server).

### Get one address for each page

An address can also have doubled slashes, or characters that are encoded without need. With `middleware.normalizeUrl`, root middleware gets the normal form of an address, however the visitor wrote it:

```ts
// veryfront.config.ts
import { defineConfig } from "veryfront";

export default defineConfig({
  middleware: { normalizeUrl: true },
});
```

The setting is off by default. Projects that `veryfront init` creates from a built-in template turn it on in `veryfront.config.ts`, unless the folder already has a config or root middleware. When it is on, `/docs/guide/`, `/docs//guide` and `/docs/%67uide` are all `/docs/guide` in `c.request.url`. For a static `public/docs/index.html`, middleware gets `/docs` at both of its addresses.

Don't turn it on if your middleware adds a slash, for example to redirect `/guide` to `/guide/`. Middleware also gets `/guide` for `/guide/`, so the redirect would repeat without end. Veryfront logs a warning with the path when that happens.

Before you turn it on, check your root middleware:

- Compare addresses without a trailing slash: `/admin`, not `/admin/`. For a prefix such as `/en/`, also check for `/en`.
- For a static `index.html`, check the address of its folder. A rule that names only `/docs/index.html` no longer matches, and a redirect to `/docs/index.html` repeats without end unless it looks for `/docs` in `c.get("originalUrl")`.
- On macOS and Windows, a static HTML file opens only at its name as written, letter case included: `/docs` opens `public/docs/index.html`, and `/Docs` answers `404`.
- The address the visitor requested is in `c.get("originalUrl")`. Use it to verify a signature over the full address.
- To redirect `/guide/` to `/guide`, look for the slash in `c.get("originalUrl")` and redirect to `c.request.url`.
- Start redirects with `/`. A browser reads a relative redirect such as `login` from the address the visitor requested.
- API routes still get the address as it was requested.

Production middleware is cached by project, environment, and immutable release or preview branch. Preview cache invalidation reloads the file after source changes, and the cache has a fixed entry limit. A missing file passes through normally.

Use root middleware for your project's application routes. Platform-managed operations can bypass project middleware and use their own access checks. Do not rely on project middleware to authorize those operations.

Production loading is fail-closed. If a declared middleware file cannot be read, compiled, or validated as a middleware export, a dedicated server does not start and a shared server returns an error only for the affected project request. Failed shared loads are not cached, so a corrected deployment can recover without restarting unrelated projects. Development loading remains nonfatal and reports the loading error in the server log.

## Application authorization after login

Use [Application authentication](./application-auth.md) when the whole app needs
a framework-owned login boundary. Veryfront admits the request before
middleware runs, then middleware can apply application authorization using the
normalized identity. Keep per-route policy in middleware or route code.

## Example: site-wide HTTP Basic Auth

A common use of root middleware is password-gating an entire site: a staging
environment, a preview, an internal tool.

### Prefer the built-in gate

Before writing middleware, know that the runtime ships this as configuration.
Set the operator environment variables in the deployment environment:

```bash
VERYFRONT_BASIC_USER=demo-user
VERYFRONT_BASIC_PASS=demo-pass
```

or configure it per project:

```ts
// veryfront.config.ts
import { getEnv } from "veryfront";

export default {
  security: {
    auth: {
      basic: {
        username: "demo-user",
        // An unset password fails config validation, which is the safe failure.
        password: getEnv("BASIC_AUTH_PASS") ?? "",
        realm: "Staging",
      },
    },
  },
};
```

Read config secrets through `getEnv` from `veryfront`, not `process.env`: the
hosted declarative config evaluator rejects `process.env` access as a
forbidden capability, while `getEnv` works in local, dedicated, and shared
runtimes.

The built-in gate compares credentials in constant time and keeps the
platform's health probes and signed control-plane traffic working, so prefer
it whenever "one username and password for the whole site" is all you need.
(`security.auth.bearer` is the token-header equivalent; configure one or the
other, not both.)

### Custom Basic Auth middleware

Write it yourself when you need logic the built-in gate does not have, say,
exempting a public path or accepting several credential pairs. This is the
root `middleware.ts` file described above, which every runtime, including the
shared hosted runtime, compiles and runs. Do not confuse it with the
`middleware.custom` config option: config-declared middleware functions are
rejected by hosted runtimes and work only when you run or self-host the
project yourself.

```ts
// middleware.ts
import type { MiddlewareHandler } from "veryfront/middleware";

function unauthorized(): Response {
  return new Response("Authentication required", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="Demo", charset="UTF-8"',
    },
  });
}

const basicAuth: MiddlewareHandler = async (c, next) => {
  // Credentials come from the project environment: the shared hosted runtime
  // delivers it through `c.env`, while local development and dedicated
  // servers expose it as `process.env`. Fail closed: if none are configured,
  // nobody gets in. Never ship fallback credentials in code.
  const user = String(c.env.BASIC_AUTH_USER ?? process.env.BASIC_AUTH_USER ?? "");
  const pass = String(c.env.BASIC_AUTH_PASS ?? process.env.BASIC_AUTH_PASS ?? "");
  if (!user || !pass) return unauthorized();

  const header = c.request.headers.get("authorization") ?? "";
  // The scheme name is case-insensitive: "basic" is as valid as "Basic".
  if (header.slice(0, 6).toLowerCase() !== "basic ") return unauthorized();

  let decoded: string;
  try {
    // atob() yields one byte per character; decode those bytes as UTF-8 so
    // non-ASCII credentials compare correctly.
    const binary = atob(header.slice(6));
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(binary, (character) => character.charCodeAt(0)),
    );
  } catch {
    return unauthorized(); // malformed base64 or invalid UTF-8
  }

  const sep = decoded.indexOf(":");
  if (sep === -1) return unauthorized();

  if (decoded.slice(0, sep) === user && decoded.slice(sep + 1) === pass) {
    return next();
  }
  return unauthorized();
};

export default basicAuth;
```

Set `BASIC_AUTH_USER` and `BASIC_AUTH_PASS` in the project environment
(`.env` locally, the environment settings of your deployment in production)
and try it:

```bash
# Expect 401 with a WWW-Authenticate challenge
curl -i http://localhost:3000/

# Expect the page with the demo credentials
curl -i -u demo-user:demo-pass http://localhost:3000/
```

Two things the hand-rolled version gives up relative to the built-in gate:
the `===` comparisons are not constant-time, and platform-managed operations
can bypass root middleware as described above. This example gates visitors
to your application routes.

## Verify it worked

Hit a route with and without the headers the middleware expects:

```bash
# Expect 401 without an Authorization header
curl -i http://localhost:3000/api/protected

# Expect 200 with a valid token
curl -i http://localhost:3000/api/protected \
  -H "Authorization: Bearer <TOKEN>"
```

For global CORS, include an `Origin` header and confirm the configured
`Access-Control-Allow-Origin` value is set on the response.
