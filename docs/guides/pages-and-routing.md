---
title: "Pages and routing"
description: "File-based routing, layouts, dynamic routes, and MDX pages."
order: 40
---

Veryfront uses file-system based routing. Folders and files under `app/` (or `pages/`) define routes; layouts compose down the tree; brackets in path segments mark dynamic params.

Examples below use the default app router. Set `router: "pages"` in `veryfront.config.ts` to switch to the pages router.

## Prerequisites

- A project created with `veryfront init` (see [Create project](../getting-started/create-project.md)).
- The dev server is the easiest way to test routes:
  `veryfront dev`.

## Router equivalents

Veryfront supports both router styles. The main difference is file shape:

| URL / capability | App router                 | Pages router            |
| ---------------- | -------------------------- | ----------------------- |
| `/`              | `app/page.tsx`             | `pages/index.tsx`       |
| `/about`         | `app/about/page.tsx`       | `pages/about.tsx`       |
| `/blog/:slug`    | `app/blog/[slug]/page.tsx` | `pages/blog/[slug].tsx` |
| `/api/users`     | `app/api/users/route.ts`   | `pages/api/users.ts`    |
| Root layout      | `app/layout.tsx`           | `pages/layout.tsx`      |

Use the app router when you want the newer directory-per-route shape. Use the pages router when you want the flatter file-per-route layout.

Set `directories.app` or `directories.pages` in `veryfront.config.ts` to choose a different folder.
Paths are relative to the project root. For example, `src/app`, `./src/app` and `src/app/` give you
the same route parameters. Use `directories.pages: "."` for pages at the project root.

If one router folder contains the other, a file can serve two addresses. With `app: "src"` and
`pages: "src/pages"`, the file `src/pages/[id]/page.tsx` can serve `/pages/7` through the App Router
and `/7/page` through the Pages Router. Both get `params.id` equal to `"7"`. Each address uses the
layouts of the router that matched it. Set `router` to choose a single router.

## Basic pages

```
app/
  page.tsx          # /
  about/page.tsx    # /about
  blog/page.tsx     # /blog
```

A page exports a default React component:

```tsx
// app/page.tsx
export default function Home() {
  return <h1>Welcome</h1>;
}
```

Run `veryfront dev` and open [http://localhost:3000](http://localhost:3000). The page should render `Welcome`.

## Route groups

For App Router pages, wrap a folder name in parentheses to share a layout without adding a URL segment. API route handlers do not support route groups.

```text
app/
  (team)/
    layout.tsx
    plan/page.tsx           # /plan
    [id]/page.tsx           # /7 sets params.id to "7"
    (reports)/notes/page.tsx # /notes
```

All three pages use the team layout. The literal page at `/plan` takes priority over `[id]`.
The address `/(team)/plan` returns 404. Static builds write the plan page to `plan/index.html`.

Give each page a distinct address. For example, `app/(sales)/plan/page.tsx` conflicts with
`app/(team)/plan/page.tsx` because both define `/plan`. Static builds check literal page conflicts before filtering which pages to generate. Runtime conflict discovery uses bounded directory traversal. If that limit is reached, a directly resolved page remains available.

## Layouts

Layouts wrap pages and persist across navigation. Create `layout.tsx` at any level:

```tsx
// app/layout.tsx
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
```

Nested layouts compose automatically:

```
app/
  layout.tsx            # Wraps everything
  page.tsx              # /
  dashboard/
    layout.tsx          # Wraps dashboard pages
    page.tsx            # /dashboard
    settings/page.tsx   # /dashboard/settings
```

`/dashboard/settings` renders inside both the root layout and the dashboard layout.

`layout.tsx` and the other supported `layout.*` extensions are reserved layout metadata at every
directory level in both routers. They wrap descendant pages and never create a `/layout` route.

### Overriding or disabling a layout

A page can opt out of the nested layout chain, or replace it with a named layout.

On `.md`/`.mdx` pages, set `layout` in the frontmatter:

```mdx
---
title: Standalone
layout: false
---

# Renders with no layout at all
```

On `.tsx`/`.jsx`/`.ts`/`.js` pages, export a `layout` constant:

```tsx
// app/standalone/page.tsx
export const layout = false;

export default function StandalonePage() {
  return <div>Renders with no layout at all</div>;
}
```

You can also put the same value in an exported `frontmatter` object:

```tsx
export const frontmatter = { layout: "marketing" };
```

The `frontmatter.layout` property accepts the same `false` and named-layout values as the direct
`layout` export.

Supported values in both cases:

- `layout: false` renders the page bare: no ancestor layouts, no default layout.
- `layout: "name"` replaces the entire nested chain with the named layout. Ancestor
  layouts (including the root layout) are not applied.

An explicit project path with a file extension, such as `@/layouts/custom.tsx` or
`@components/CustomLayout.tsx`, loads that file directly, without falling back to
convention-based discovery. Plain names resolve from, in order:

1. `layouts/<name>.{tsx,mdx,md,jsx,ts,js}` - anything in `layouts/` is a layout.
2. `components/<Name>Layout.*` or `components/Layout.*`.

A project-wide default can also be set with `layout` in `veryfront.config.ts`; a page's
`layout` frontmatter or export always wins over the config default.

## Dynamic routes

Use brackets for dynamic segments:

```
app/
  blog/[slug]/page.tsx      # /blog/:slug
  users/[id]/page.tsx       # /users/:id
```

Access params via the `usePageContext` hook:

```tsx
// app/blog/[slug]/page.tsx
"use client";
import { usePageContext } from "veryfront/context";

export default function BlogPost() {
  const { params } = usePageContext();
  return <h1>Post: {params.slug}</h1>;
}
```

Open [http://localhost:3000/blog/hello](http://localhost:3000/blog/hello). The page should render `Post: hello`.

### Catch-all routes

Use `[...segments]` to match multiple path segments:

```
app/docs/[...segments]/page.tsx   # /docs/a, /docs/a/b, /docs/a/b/c
```

## MDX pages

Rename any page to `.mdx` to write content in Markdown with JSX:

```mdx
{/* app/about/page.mdx */}

# About Us

We build tools for developers.

<TeamGrid members={team} />
```

You can import project components by alias or relative path, with or without the
file extension. For example, in `pages/doc.mdx`, both `@/lib/counter` and
`../lib/counter.tsx` resolve to `lib/counter.tsx`. Publish a new release to
rebuild the browser code for an existing site. MDX layouts also support relative
imports. For example, `../lib/counter.tsx` in `app/layout.mdx` or
`pages/layout.mdx` resolves to `lib/counter.tsx`.

Circular imports in files imported by an MDX page are not supported. The error
names the import chain. Move shared values into a separate file to break the cycle.

In local MDX module graphs, an import map can override a bare Node built-in
specifier such as `fs`. Registry packages declared in `dependencies` or
`devDependencies` can also take precedence over a bare built-in. Use
`node:fs` to explicitly import the built-in, or an import map to point to a
local replacement.

For [data fetching](./data-fetching.md), export `getServerData` or
`getStaticData` from a TSX page. MDX pages do not receive props from their
own data functions. Use frontmatter for values stored with the page:

```mdx
---
title: "About"
description: "Learn about the team."
---

# {frontmatter.title}
```

Access frontmatter from components using `usePageContext()` from `veryfront/context`:

```tsx
"use client";
import { usePageContext } from "veryfront/context";

function PageTitle() {
  const { frontmatter } = usePageContext();
  return <h1>{String(frontmatter.title ?? "")}</h1>;
}
```

### Override rendered MDX elements

Wrap an MDX page or layout with `MDXProvider` to replace generated elements:

```tsx
import type React from "react";
import { MDXProvider } from "veryfront/mdx";

const docsComponents = {
  h1: (props: React.ComponentProps<"h1">) => <h1 className="docs-title" {...props} />,
  a: (props: React.ComponentProps<"a">) => <a {...props} rel="noreferrer" />,
};

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return <MDXProvider components={docsComponents}>{children}</MDXProvider>;
}
```

`MDXProvider` applies during server rendering and browser hydration in both
routers. Use the provider from `veryfront/mdx`. Supply named components such as
`Card` in the same map to use `<Card />` in MDX without an import. An explicit
page `components` prop overrides the provider map.

Nested providers inherit entries from outer providers. A nearer provider wins
for duplicate keys. Call `useMDXComponents(localOverrides)` when a component
needs the effective map; local entries take final precedence.

`MDXProvider` supplies application-owned React components to already compiled
MDX. It does not compile or sanitize arbitrary strings. Render runtime Markdown
strings with `veryfront/markdown`.

### Reading server data from a layout or nested component

A page's [`getServerData`](./data-fetching.md) props are passed to the page
component. To read them from a layout or a deeply-nested component without
prop-drilling, use `usePageContext().data`:

```tsx
import { usePageContext } from "veryfront/context";

function Greeting() {
  const { data } = usePageContext();
  return <p>{data.greeting as string}</p>;
}
```

`data` is the object your page returned as `getServerData`'s `props`. It is
populated identically on the server render, in the hydration markup, and after
client-side navigation. A page without `getServerData` sees an empty object.

## Client components

Pages and components render on the server first, then run in the browser too, so
their code is sent to the browser. Read private values in `getServerData` or an
API route instead. Anything a page file exports can reach the browser, so keep
secrets in files that only the server loads. A login check in root middleware
doesn't change this: [page code is public](./middleware.md#page-code-is-public),
also the text of an MDX page.

Code at the top level of a page file runs in the browser too, also when only a
data function uses its result. To keep setup on the server, call it inside the
data function:

```tsx
import { getEnv } from "veryfront";

export async function getServerData() {
  const region = getEnv("STORE_REGION");
  return { props: { region } };
}
```

When you run `veryfront dev` with an App Router layout that returns `<html>`,
the browser loads synchronous layouts with the client page so they can share
React context. Use an async layout for server-only imports. The server renders
that layout and its ancestors. Put any context provider the page needs in a
client layout below the async layout. File edits reload authored documents to
refresh server-rendered layouts and data.

With [React Server Components](./configuration.md#experimental-features) turned
on, as in projects that `veryfront init` creates from a built-in template, App Router
components stay on the server unless their file starts with
`"use client"` or a client component imports them. Everything a client component
imports is sent to the browser too. Add `"use client"` to components that use
state, effects or event handlers:

```tsx
"use client";

import { useState } from "react";

export default function Counter() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>Count: {count}</button>;
}
```

With server components turned off, which is the default without that setting, the
browser runs App Router pages too. Anyone who can open the page can then read its code and the code of the
files it imports, also without `"use client"`. Keep secrets and private logic out of
them. Load private data in [`getServerData`](./data-fetching.md), whose code stays on
the server, or enable `experimental.rsc`. Veryfront warns when such a page is an
`async` component, in the log of `veryfront dev` and of the project.

With server components turned off, published sites and hosted Previews warn when an
App Router page without `"use client"` calls a React state or effect hook or passes
an event handler to an HTML element. Read the warning in your project's logs in
Studio. Add `"use client"` to the page. To use smaller client components instead,
enable `experimental.rsc`. Veryfront reports this warning once per file and release.
For Previews without a release, it checks again when the page source changes.
This check reads only the page itself, so no warning does not prove that imported
components are interactive.
Client files, including `.client.tsx` files, and `veryfront dev` do not trigger this
interactivity warning.

A context provider in a layout that stays on the server doesn't reach client components in the browser.
Put it in a client component, a file that starts with `"use client"`, that wraps the components that need it. The server log warns
about most layouts that wrap `children` in such a provider.

## Navigation

Use the `Link` component for client-side navigation:

```tsx
import { Link } from "veryfront/router";

export default function Nav() {
  return (
    <nav>
      <Link href="/">Home</Link>
      <Link href="/about">About</Link>
    </nav>
  );
}
```

Veryfront can prefetch eligible internal links before navigation. Use
`prefetch={false}` when a link must not prefetch.

Programmatic navigation:

```tsx
"use client";

import { useRouter } from "veryfront/router";

export default function LoginForm() {
  const router = useRouter();

  async function handleSubmit() {
    await login();
    router.push("/dashboard");
  }

  return <form onSubmit={handleSubmit}>...</form>;
}
```

### Reading the live location

`useRouter()` is the single hook for location and navigation. Its `pathname`,
`query`, and `params` update reactively on client-side navigation:

```tsx
"use client";

import { useRouter } from "veryfront/router";

export default function Filters() {
  const { pathname, query, params } = useRouter();
  return <p>{pathname} · {params.category} · sort: {query.sort ?? "none"}</p>;
}
```

By default a query-only navigation refetches the page so server data that
depends on the query is never shown stale. If a page's query is purely
client-side state (tabs, filters), opt into the soft fast path, updating the
URL and re-rendering without a refetch, with the router's `shouldRevalidate`
option.

## Static file addresses

Static files use public addresses in local development, hosted Previews and released
sites. Names beginning with a dot are reserved, including encoded spellings.
The public `.well-known` directory and generated `/.veryfront/optimized-images/`
addresses remain available. Nested names in those addresses follow the same rule.

Authored API routes can use dot-prefixed names. They are handled by API routing,
independently of static file lookup.

## Verify it worked

Start the dev server and request each page you added:

```bash
veryfront dev
curl -I http://localhost:3000/
curl -I http://localhost:3000/about
curl -I http://localhost:3000/blog/hello
```

Each request should return `HTTP/1.1 200 OK`. Visit the same URLs in a browser
to confirm the React component renders without console errors.
