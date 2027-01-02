---
title: "API routes"
description: "HTTP handlers, request parsing, and streaming responses."
order: 60
---

An API route is a file under `app/api/` (or `pages/api/`) that exports named HTTP method handlers. Handlers receive the standard Web `Request` and return a `Response`.

The router style changes the file location and the handler's argument shape. The request and response APIs are the same in both.

## Prerequisites

- A project created with `veryfront init` (see [Create project](../getting-started/create-project.md)).
- The dev server running (`veryfront dev`) or a build target you can hit with
  HTTP.

## Router module shapes

Use `app/api/**/route.ts` in the app router. Export named HTTP method handlers. Each handler receives the `Request` directly and receives route params in the second argument.

```ts
// app/api/hello/route.ts
export function GET() {
  return Response.json({ message: "Hello, world!" });
}
```

Use `pages/api/**` in the pages router. Export named HTTP method handlers or a `default` fallback handler. Each handler receives an `APIContext` as `ctx`; use `ctx.request` for the raw request, `ctx.params` for route params, `ctx.query` for query parameters, and `ctx.json(data)` or `Response.json(data)` to return JSON. To read a posted JSON body, use `ctx.body()`, which parses it once and answers a 400 if it is malformed.

```ts
// pages/api/hello.ts
import type { APIContext } from "veryfront";

export function GET(ctx: APIContext) {
  return ctx.json({ message: "Hello, world!" });
}

export async function POST(ctx: APIContext) {
  const { name } = await ctx.body<{ name: string }>();
  return ctx.json({ message: `Hello, ${name}!` });
}
```

## Basic route

```ts
// app/api/hello/route.ts
export function GET() {
  return Response.json({ message: "Hello, world!" });
}
```

This creates `GET /api/hello`.

Try it with the dev server running:

```bash
curl http://localhost:3000/api/hello
```

The response should be:

```json
{ "message": "Hello, world!" }
```

## HTTP methods

Export any standard HTTP method:

```ts
// app/api/users/route.ts
const users = [{ id: "user_123", name: "Test User" }];

export async function GET() {
  return Response.json(users);
}

export async function POST(request: Request) {
  const body = await request.json();
  const user = { id: "user_456", ...body };
  return Response.json(user, { status: 201 });
}

export async function DELETE(request: Request) {
  const { id } = await request.json();
  if (!id) return Response.json({ error: "Missing id" }, { status: 400 });
  return new Response(null, { status: 204 });
}
```

The same pages router route uses `ctx`:

```ts
// pages/api/users.ts
import type { APIContext } from "veryfront";

const users = [{ id: "user_123", name: "Test User" }];

export async function GET(ctx: APIContext) {
  return ctx.json(users);
}

export async function POST(ctx: APIContext) {
  const body = await ctx.body<Record<string, unknown>>();
  const user = { id: "user_456", ...body };
  return ctx.json(user, { status: 201 });
}

export async function DELETE(ctx: APIContext) {
  const { id } = await ctx.body<{ id?: string }>();
  if (!id) return ctx.json({ error: "Missing id" }, { status: 400 });
  return new Response(null, { status: 204 });
}
```

## Dynamic parameters

Use brackets in the path, then read params from the route context:

```ts
// app/api/users/[id]/route.ts
export async function GET(
  _request: Request,
  { params }: { params: Record<string, string> },
) {
  const id = params.id;

  if (!id) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  const user = { id, name: "Ada Lovelace" };
  return Response.json(user);
}
```

In the pages router, params are available on `ctx.params`:

```ts
// pages/api/users/[id].ts
import type { APIContext } from "veryfront";

export async function GET(ctx: APIContext) {
  const id = String(ctx.params.id ?? "");

  if (!id) {
    return ctx.json({ error: "Not found" }, { status: 404 });
  }

  const user = { id, name: "Ada Lovelace" };
  return ctx.json(user);
}
```

## Request parsing

### Set a request body limit

Self-hosted app and pages routes that run in the server process accept up to
1 MiB (1,048,576 bytes) by default. Veryfront counts bytes as it reads the
body. If the body exceeds the limit, Veryfront returns HTTP 413 before
calling the route handler.

Veryfront buffers the complete body before calling an in-process route.
A route that reads `request.body` receives buffered bytes after the upload
finishes.

Export `maxBodySize` as a non-negative integer in bytes to change the limit
for one route. Include form fields and multipart boundaries when you size an
upload route. This route accepts up to 5 MiB.

```ts
// app/api/size/route.ts
export const maxBodySize = 5 * 1024 * 1024;

export async function POST(request: Request) {
  const body = await request.arrayBuffer();
  return Response.json({ bytes: body.byteLength });
}
```

On sites that Veryfront hosts, the 1 MiB default does not apply, and a route
without `maxBodySize` can read `request.body` while the upload is running. An
exported `maxBodySize` applies there when the route runs in the server process.

Isolated workers keep their separate 10 MiB limit. On a server you host
yourself, `createWorkflowHandler` also applies a 10 MiB default. To accept
workflow requests over 1 MiB there, export `maxBodySize` from the route that
mounts the handler. Over 10 MiB, set it in the handler options too. The
smaller limit applies.

Routes that mount `createChatUploadHandler` or `createUploadHandler` also need
this export. Set it to the factory's complete multipart budget, including
form fields and boundaries. A factory option does not change the route limit.
See the [chat upload example](./chat-ui.md) and
[RAG upload example](./build-a-rag-app.md).

### JSON body

```ts
export async function POST(request: Request) {
  const { name, email } = await request.json();
  // ...
}
```

### Form data

```ts
export async function POST(request: Request) {
  const form = await request.formData();
  const file = form.get("avatar") as File;
  // ...
}
```

### Query parameters

```ts
export async function GET(request: Request) {
  const url = new URL(request.url);
  const page = url.searchParams.get("page") ?? "1";
  // ...
}
```

### Headers and cookies

```ts
export async function GET(request: Request) {
  const token = request.headers.get("authorization");
  const cookie = request.headers.get("cookie");
  // ...
}
```

## Streaming responses

Return a `ReadableStream` for real-time data:

```ts
// app/api/stream/route.ts
export function GET() {
  const stream = new ReadableStream({
    start(controller) {
      let i = 0;
      const interval = setInterval(() => {
        controller.enqueue(new TextEncoder().encode(`data: ${i++}\n\n`));
        if (i > 10) {
          clearInterval(interval);
          controller.close();
        }
      }, 100);
    },
  });

  return new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  });
}
```

## Chat endpoint

The most common API route pattern in Veryfront connects a chat UI to an agent:

```ts
// app/api/ag-ui/route.ts
import { createAgUiHandler } from "veryfront/agent";

export const POST = createAgUiHandler("assistant");
```

Messages use Veryfront's parts-based chat message format with `id`, `role`,
and `parts` fields. The route responds with AG-UI SSE and pairs with `useChat`
configured for `/api/ag-ui` on the client. See the [Chat UI](./chat-ui.md)
guide.

### Require authorization for an agent

AG-UI routes accept callers by default. CSRF checks do not authenticate a caller.
Set `authorize` to require credentials before agent lookup, request parsing, or
execution, including when an isolated route references an agent by id:

```ts
// app/api/ag-ui/route.ts
import { createAgUiHandler } from "veryfront/agent";
import { getEnv } from "veryfront/platform/env";

export const POST = createAgUiHandler("assistant", {
  authorize: (request) => {
    const token = getEnv("AG_UI_TOKEN");
    return Boolean(token) && request.headers.get("authorization") === `Bearer ${token}`;
  },
});
```

Set `AG_UI_TOKEN` to a secret in your project's environment. Programmatic callers
send that secret as `Authorization: Bearer <TOKEN>`. Missing or invalid credentials
receive HTTP 401 before the agent runs. An unset secret rejects all callers.

The callback receives a cloned request and can return a boolean or a `Response`,
synchronously or asynchronously. Return `true` to continue, `false` for HTTP 401,
or a `Response` to send your own status, headers, and body. A thrown error stops
the request with a generic HTTP 500. The request body limit applies before the
callback runs. Agent checks use the same authorization callback.

For browser chat, validate your application's session cookie in `authorize`.
Do not ship the bearer secret to the browser. Templates leave authorization off
because they do not define an application sign-in flow.

### Add context before an agent runs

Use `beforeStream` to add messages to a request or to stop it with your own
`Response`. See [Add request preprocessing](./chat-ui.md#add-request-preprocessing)
for an example.

On a server that runs API routes in an isolated worker, `beforeStream` runs in
the worker and the agent runs in the host process:

- Return plain data with text, tool, image or file message parts.
- You can edit `messages` and `context` in place. If you return
  `replaceMessages`, the agent uses that list instead of the edited messages.
- On a server that many projects share, only `userId` of a returned `context`
  reaches the run.
- `onComplete` and `runtimeRestrictions` are not supported for an agent
  referenced by id. The route answers HTTP 501.

See [Self-hosting](./self-hosting.md) for the isolation settings.

## Verify it worked

Call each handler with `curl` from another terminal while `veryfront dev` is
running:

```bash
curl -i http://localhost:3000/api/hello
curl -i -X POST http://localhost:3000/api/echo \
  -H "Content-Type: application/json" \
  -H "Cookie: __Host-vf_csrf=local-check" \
  -H "x-csrf-token: local-check" \
  -d '{"hello":"world"}'
```

A working handler returns the expected status code and a JSON or streamed
body. A `404` means the file path does not match the URL; a `405` means the
HTTP method handler is not exported.

## Use an npm package in an API route

If your route runs in the server process, install your npm packages in the
project's `node_modules` and import them by name. In this mode, Veryfront
links only `react` and `react-dom` from the dependency store, including versioned
imports of those packages. Explicit versioned
imports such as `remark-gfm@4.0.1` and `npm:remark-gfm@4.0.1` fail with
[`host-stored-dependency-not-linked`](./errors.md#host-stored-dependency-not-linked): stored dependency code is not linked into the host
process. Install the package and import it by name, or use a worker build.

If your route runs in an isolated worker, Veryfront links packages into the
route at build time. Choose one of these import forms.

- A bare name like `remark-gfm` uses the installed package in `node_modules`.
  If the package is missing, Veryfront links it from the dependency store
  using the version or range in `package.json`, if declared.
- A versioned name like `remark-gfm@4.0.1` selects that version directly.
- The `npm:` prefix works with or without a version, as in `npm:remark-gfm`
  or `npm:remark-gfm@4.0.1`.
- If your project allows `esm.sh`, you can import
  `https://esm.sh/remark-gfm@4.0.1` directly or through an import map.

Veryfront rejects a stored package that imports a restricted built-in module
such as `node:vm`. Bundled packages count toward the worker's
[4 MiB limit on prepared code per route](#reduce-an-oversized-route).

If Veryfront cannot build a missing package, see
[`dependency-unavailable`](./errors.md#dependency-unavailable). If a stored
package fails its hash check, see
[`dependency-integrity-mismatch`](./errors.md#dependency-integrity-mismatch).

## Use Zod in a local API route

The local API loader cannot validate the remote bundles at `https://esm.sh/zod@3`
and `https://esm.sh/zod@4`. To use the installed package instead, follow these steps.

1. Remove any import map entry that maps `zod` to esm.sh. Check `imports` in
   `deno.json` or the file it names in `importMap`. The mapping takes precedence
   over the installed package.
2. Run `npm install zod@3` or `npm install zod@4` in your project to match the
   major version you use.
3. Use `import { z } from "zod"` in your route.

## Reduce an oversized route

An isolated worker accepts up to 4 MiB (4,194,304 bytes) of prepared code
per route. The limit includes the code that Veryfront bundles from imported
packages and shared modules.

If the route exceeds the limit, open its URL in preview or check your project
logs. The error shows the route pattern, prepared size, and limit. Production
requests receive a generic HTTP 500 response.

Remove unused imports, import only the package features you need, or load
large data files at runtime instead of embedding them in the handler.
