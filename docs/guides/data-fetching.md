---
title: "Data fetching"
description: "Server data, static generation, and client-side fetching."
order: 50
---

Veryfront pages can load data three ways: `getServerData` on every request,
`getStaticData` during static generation and cacheable production requests, or
`fetch` from a client component.

Examples below use the default app router. Set `router: "pages"` in `veryfront.config.ts` to switch to the pages router.

## Prerequisites

- A project with at least one page (see
  [Pages and routing](./pages-and-routing.md)).
- A data source you can call from server code, build-time scripts, or the
  browser (REST API, database, or in-memory data).

## Server data

`getServerData` runs on every request. Use it when data depends on the request,
such as authentication, query parameters, or cookie reads:

```tsx
// app/dashboard/page.tsx
import type { DataContext } from "veryfront";

export async function getServerData({ query }: DataContext) {
  const name = query.get("name") ?? "Ada";
  return { props: { user: { name } } };
}

export default function Dashboard({ user }: { user: { name: string } }) {
  return <h1>Welcome, {user.name}</h1>;
}
```

Run `veryfront dev` and open [http://localhost:3000/dashboard?name=Grace](http://localhost:3000/dashboard?name=Grace). The page should render `Welcome, Grace`.

`getServerData`, `getStaticData`, and `getStaticPaths` are reserved server data
export names in browser project modules. Veryfront strips their bodies from
browser bundles, and imports used exclusively by those stripped hooks are removed
entirely, including their top-level side effects. Put client initialization in a
separate client-referenced module or a bare side-effect import that is not only
used by a server data hook.

Declare server data hooks in the page module. Do not re-export a hook from
another file:

```tsx
// Do not use this form.
export { getServerData } from "../server/loaders.ts";
```

A re-export has no local body for Veryfront to empty, so the browser build
fails instead of shipping the loader and its transitive server graph. Import the
server helper and call it from a local hook:

```tsx
import type { DataContext } from "veryfront";
import { loadDashboard } from "../server/loaders.ts";

export async function getServerData(ctx: DataContext) {
  return { props: await loadDashboard(ctx) };
}
```

The `props` you return are passed to the page component. To read the same props
data from a layout or nested component without prop-drilling, use
`usePageContext().data` (see
[Pages and routing](./pages-and-routing.md)). Veryfront serializes that data
into hydration markup and restores it after client-side navigation; do not rely
on JavaScript object identity surviving serialization.

The `DataContext` provides:

| Property  | Type                                 | Description                                 |
| --------- | ------------------------------------ | ------------------------------------------- |
| `request` | `Request`                            | The incoming HTTP request                   |
| `params`  | `Record<string, string \| string[]>` | Route parameters (e.g. `{ slug: "hello" }`) |
| `query`   | `URLSearchParams`                    | Query string parameters                     |
| `url`     | `URL`                                | Parsed request URL                          |
| `signal`  | `AbortSignal` (optional)             | Cancellation for this data load             |

### Stop work when rendering ends early

Pass `context.signal` to cancellable operations such as
`fetch(url, { signal: context.signal })`. Both `getServerData` and
`getStaticData` receive this signal. Script pages can use `context.signal`
in their render and metadata functions. Script rendering has a 20-second
deadline. RSC content-component module loading has a 40-second deadline.

On a disconnect or deadline, Veryfront stops waiting for the result.
Host code that ignores the signal can keep running. In an isolated worker,
Veryfront can terminate the worker without running abort listeners.
Background revalidation and shared work such as CSS compilation can finish
and populate caches. Synchronous rendering with `renderToString` runs to
completion.

### Keep a helper on the server

Add `import "server-only";` to a helper that only server components or data
functions should load. For example, put the marker in the loader used by
`getServerData` above.

```ts
// app/server/loaders.ts
import "server-only";
import type { DataContext } from "veryfront";

export function loadDashboard({ query }: DataContext) {
  return { user: { name: query.get("name") ?? "Ada" } };
}
```

When building pages, server components, data functions and API routes,
Veryfront resolves the marker to an empty module. You do not need to install
a package. `npm:server-only` and versioned imports such as `server-only@0.0.1`
and `npm:server-only@0.0.1` work the same way.

If a client component imports the helper, even through another module,
Veryfront refuses to bundle it for the browser. Move the call into a server
component or a data function and pass only the values the browser needs as
props. The marker protects the module source. Values you return in `props`
are still visible to the browser.

## Set response headers and cookies

Return `headers` or `cookies` from `getServerData` to add metadata to the full
document response:

```tsx
// app/account/page.tsx
import type { DataResult } from "veryfront";

interface AccountProps {
  displayName: string;
}

export function getServerData(): DataResult<AccountProps> {
  const sessionId = crypto.randomUUID();

  return {
    props: { displayName: "Ada" },
    headers: { "x-account-state": "fresh" },
    cookies: [{
      name: "session",
      value: sessionId,
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
    }],
  };
}

export default function Account({ displayName }: AccountProps) {
  return <h1>Welcome, {displayName}</h1>;
}
```

Each cookie supports `name`, `value`, `domain`, `path`, `expires`, `maxAge`,
`httpOnly`, `secure`, and `sameSite`. Use an RFC 7231 date string for
`expires`. Veryfront URI-encodes cookie values and emits every cookie as a
distinct `Set-Cookie` field.

Veryfront owns CORS, cache, content, redirect, security, transport, and
`x-veryfront-*` headers. Returning one of those headers throws an error. Use
`cookies` instead of a `Set-Cookie` entry in `headers`.

Layouts merge from outermost to innermost, then the page. The closest loader
wins when custom header names conflict. Cookies append in that same order.
Any response with a cookie uses `no-cache`, omits its ETag, and is not stored
in the render cache.

Response metadata applies to full document responses. `getStaticData` rejects
it because static caches must not replay response cookies. Use an API route or
middleware when a client-side navigation request must write response metadata.

## Static data

`getStaticData` supplies cacheable data for static builds and production
requests. Use it for content that does not depend on request headers, cookies,
or request bodies:

```tsx
// app/blog/page.tsx
type Post = { slug: string; title: string };

export async function getStaticData() {
  const posts: Post[] = [
    { slug: "hello", title: "Hello" },
    { slug: "workflow", title: "Workflow notes" },
  ];
  return { props: { posts } };
}

export default function Blog({ posts }: { posts: Post[] }) {
  return <ul>{posts.map((post) => <li key={post.slug}>{post.title}</li>)}</ul>;
}
```

The static build skips dynamic route segments such as `[slug]`. Exporting
`getStaticPaths` does not generate those routes. Use a fixed route for static
output, or serve dynamic routes at request time with `getServerData`.

`getStaticData` receives `params`, `url`, and the optional `signal`. It does not receive `request`,
request headers, cookies, a body, or a separate `query` property. Read query
parameters from `url.searchParams`; the complete URL, including the query
string, participates in static cache identity.

## Revalidate static data

Set `revalidate` to a finite, non-negative number of seconds to refresh static
data after it becomes stale:

```tsx
export async function getStaticData() {
  const response = await fetch("https://api.example.com/posts");
  const posts = await response.json();

  return {
    props: { posts },
    revalidate: 60,
  };
}
```

Veryfront serves the cached result while one background refresh runs. A failed
refresh keeps the live cached result. Omit `revalidate` or set it to `false` to
disable background refreshes.

## Redirects and 404s

Return `redirect()` or `notFound()` from `getServerData` or `getStaticData`:

```tsx
import { type DataContext, notFound, redirect } from "veryfront";

export async function getServerData({ params }: DataContext) {
  if (params.slug === "old-post") return redirect("/blog/hello");
  if (params.slug !== "hello") return notFound();

  return { props: { post: { title: "Hello" } } };
}
```

`redirect()` accepts an optional second argument for permanent redirects:

```ts
redirect("/new-url", true); // 301 permanent redirect
```

When redirecting from `getServerData`, pass response metadata as the third
argument to set a cookie or header on the redirect response:

```ts
import { redirect } from "veryfront";

export function getServerData() {
  const sessionId = crypto.randomUUID();

  return redirect("/account", false, {
    cookies: [{
      name: "session",
      value: sessionId,
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
    }],
  });
}
```

Throwing works the same way. `throw notFound()` and `throw redirect(...)` behave exactly like returning them, which is useful inside a helper that has no clean way to return to the data function:

```tsx
import { type DataContext, notFound } from "veryfront";

const posts = [{ slug: "hello", title: "Hello" }];

function requirePost(slug: string) {
  const post = posts.find((item) => item.slug === slug);
  if (!post) throw notFound();

  return post;
}

export function getServerData({ params }: DataContext) {
  return { props: { post: requirePost(String(params.slug)) } };
}
```

Only the objects `notFound()` and `redirect()` produce are read as control flow. Every other thrown value is an error, including an object that happens to carry a `notFound` property, such as a parsed error body from an upstream API.

To restrict redirects to the current request origin and selected external
origins, configure an allowlist:

```ts
import { defineConfig } from "veryfront";

export default defineConfig({
  security: {
    redirects: {
      allowedOrigins: ["https://accounts.example.com"],
    },
  },
});
```

The allowlist uses exact canonical origins, including the scheme and port when
present. Do not include a path, query, fragment, credentials, or trailing slash.
Root-relative, path-relative, query-only, fragment-only, and same-origin
destinations remain allowed. Use an empty list to permit only same-origin
redirects. Omit `security.redirects` to preserve unrestricted redirect
behavior. The policy applies equally to returned and thrown `redirect()`
results during full-page and client-side navigation.

## Client-side fetching

For data that loads after the page renders, fetch in a client component:

```tsx
"use client";

import { useEffect, useState } from "react";

export default function Search() {
  const [results, setResults] = useState<{ id: string; title: string }[]>([]);

  useEffect(() => {
    fetch("/api/search?q=react")
      .then((r) => r.json())
      .then(setResults);
  }, []);

  return <ul>{results.map((r) => <li key={r.id}>{r.title}</li>)}</ul>;
}
```

## Verify it worked

- For `getServerData`, hit the page with `curl http://localhost:3000/<path>`
  and confirm the response contains the value you returned in `props`.
- To verify response metadata, run
  `curl -sD - -o /dev/null http://localhost:3000/<path>` and inspect the
  custom header and separate `Set-Cookie` fields.
- For `getStaticData`, run `veryfront build` and inspect the generated HTML
  for the page. The HTML should contain the static value rather than a
  client-side fetch loop.
- For client-side fetching, open the browser dev tools network tab. The
  request should fire after the page paints and the rendered output should
  match the response.

### Variable keys in data functions

Your own files can read a variable key, such as `texts[lang][key]`, when the
compiled server runs them in a separate process for the project. The table can
come from the same file, another file, a prop or a parameter.

Destructuring with a variable key, such as `const { [id]: item } = items`, is
refused unless `items` is a plain object declared in the same module. Read
`items[id]` instead. To copy an object without one entry, filter its entries:

```ts
function withoutItem(items: Record<string, string>, id: string) {
  return Object.fromEntries(Object.entries(items).filter(([key]) => key !== id));
}
```

In every other project worker, a data function can read a variable key only from
a plain object declared in the same module. To support both, keep a translation
table beside the helper that reads it, and import that helper from your page:

```ts
const texts: Record<string, string> = { greeting: "Hello" };

export function text(key: string) {
  return texts[key];
}
```

Nested lookups such as `texts[lang][key]` are refused there, even when the table
is declared in the same module. Use a flat table or a `Map` for these lookups.

In those workers, use a `Map` and its `get(key)` method for a table that is
passed as a parameter or imported from another module. The module check cannot prove that an arbitrary value
is a plain object. A variable property key on a function can reach its
`constructor` and execute code outside the remote import checks, so that lookup
is refused before the module runs.
