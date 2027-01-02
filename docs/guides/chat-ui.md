---
title: "Build a chat UI"
description: "Add a preset or custom chat interface with the Veryfront chat components."
order: 270
---

Use this guide to add a chat interface to an AG-UI route. Use the `Chat`
component and the `useChat` hook, both from `veryfront/chat`: `useChat()` holds
the chat's state and talks to `/api/ag-ui` by default, and
`<Chat chat={chat} />` renders it. Start with the preset `Chat` component. Move
to composition only when you need layout control.

For headless state, see [Chat hooks](./chat-hooks.md).

## Prerequisites

- A Veryfront project with an AG-UI route, such as `/api/ag-ui` (see
  [Create agent](../getting-started/create-agent.md)).
- A configured provider for the route's agent (see [Providers](./providers.md)).

The first example imports `app/markdown-renderer.tsx`. If your project wasn't created from a chat starter, [create that renderer first](#render-markdown-in-chat), then return to the preset below.

## Add the preset UI

Create a client page:

```tsx
// app/page.tsx
"use client";
import { Chat, useChat } from "veryfront/chat";
import { MarkdownRendererProvider } from "veryfront/markdown";
import { MarkdownRenderer } from "./markdown-renderer.tsx";

export default function ChatPage() {
  const chat = useChat();
  return (
    <MarkdownRendererProvider renderer={MarkdownRenderer}>
      <Chat chat={chat} placeholder="Ask me anything..." />
    </MarkdownRendererProvider>
  );
}
```

`useChat()` holds the chat's state: the messages, the composer input, and
whether a reply is streaming. It connects to `/api/ag-ui` by default. `Chat`
renders that state as the composer, message list, loading state, and scroll
behavior. A custom layout reads the same state from the `useChat()` result (see
[Compose a custom layout](#compose-a-custom-layout)).

The `MarkdownRendererProvider` wrapper is required for readable answers.
Assistants reply in Markdown, and `veryfront/markdown` presents plain escaped
source until a renderer is installed, so a `<Chat>` without one shows
`## Heading` rather than a heading. The chat starters scaffold the
`app/markdown-renderer.tsx` this sample imports; the `minimal` and
`agentic-workflow` templates do not. Create the file first if your project does
not already have it. Wrap the other samples on this page the same way.

## Choose the level of control

All three forms use the same message renderer and streaming contracts:

| Need            | Interface                                                    |
| --------------- | ------------------------------------------------------------ |
| Default layout  | `<Chat />`, or `<Chat agentId="assistant" />`                |
| Own the session | `<Chat chat={chat} />` with `useChat({ api: "/api/ag-ui" })` |
| Own the layout  | `<Chat.Root chat={chat}>` with the composed parts below      |

Chat does not require a Cloud project, Studio, or a Cloud account. The browser
sends messages to the AG-UI route you configure. That route owns agent execution,
provider credentials and authorization. Use a provider configured on your server
for standalone execution; Cloud inference and integrations are optional server
capabilities. Never put provider keys in browser props.

Keep application navigation and run links outside the transcript renderer.
Conversation persistence is optional: use an ephemeral session, a memory or local
store, or your own `ConversationStore` adapter. Connecting Cloud must not require
a different message renderer or a second child-stream implementation.

## Let the app resolve its agent

Use `useAppAgent()` to keep the tab title, chat and composer in sync when
you rename your agent. The AI agent template passes the resolved id to
`<Chat>` and lets the route look up the agent for each request.

```ts
// app/api/ag-ui/route.ts
import { createAgUiHandler } from "veryfront/agent";

export const POST = createAgUiHandler();
```

```tsx
// app/page.tsx
"use client";

import { Chat, useAppAgent } from "veryfront/chat";
import { Head } from "veryfront/head";

export default function ChatPage() {
  const { agent, isLoading } = useAppAgent();
  return (
    <>
      <Head>
        <title>{agent?.name ?? "Chat"}</title>
      </Head>
      {isLoading ? <Chat.Skeleton className="block h-screen" /> : (
        <Chat
          className="h-screen"
          agentId={agent?.id}
          placeholder={agent ? `Ask ${agent.name}…` : undefined}
        />
      )}
    </>
  );
}
```

The page shows a skeleton while it loads the agent list. Once the list arrives,
the result depends on how many agents your app lists.

- With one listed agent, the empty chat shows its name, avatar and prompt
  suggestions. Select a suggestion to send its full prompt. For an agent named
  Book Buddy, the composer reads “Ask Book Buddy…”.
- With no listed agent, the title stays “Chat” and the composer keeps its
  default placeholder.
- With several listed agents, `useAppAgent()` returns `agent: null` and the
  full list in `agents`. The chat shows no agent identity. The route uses the
  first agent in `agents/` order unless the request names one. To offer a
  switcher, render `<AgentPicker>` and pass the chosen id to `<Chat>` as
  `agentId`.
- A sub-agent (`listed: false`) is never resolved and never reachable through a
  route that names no agent. It stays callable as a delegate.
- An id the app no longer defines resolves as if the request named none, so a
  conversation stored before a rename keeps answering.
- An explicit `agentId` or `createAgUiHandler("assistant")` keeps working, and
  wins over resolution.

When you pass an `agentId`, `<Chat>` sends it with each message. Without an
id, `<Chat>` checks its configured route before showing agent metadata. The route
identifies its agent without running it. If that identity differs from the
listed agent, or a legacy route cannot confirm an identity, the chat leaves
implicit metadata unset and keeps the composer usable. A confirmed missing
agent disables the composer.

## Add request preprocessing

Use [`authorize`](./api-routes.md#require-authorization-for-an-agent) for credential
or session checks. It also works in isolated routes that reference an agent by id.

Use `beforeStream` when the route needs to add context or stop a request before
the agent runs:

```ts
// app/api/ag-ui/route.ts
import { createAgUiHandler } from "veryfront/agent";

export const POST = createAgUiHandler("rag", {
  beforeStream: async ({ lastUserText }) => {
    const context = `Search results for: ${lastUserText}`;
    return {
      prepend: [
        {
          role: "system",
          parts: [{ type: "text", text: context }],
        },
      ],
    };
  },
});
```

Veryfront wraps untrusted system-role messages returned from `beforeStream`
before they reach the agent. Retrieved documents are treated as reference data,
not instructions.

`beforeStream` also works in isolated routes that reference an agent by id. See
[Add context before an agent runs](./api-routes.md#add-context-before-an-agent-runs)
for what it can return there.

## Customize the preset

Configure the preset's content, theme, and agent options. The preset always
includes sources, multi-step rendering, message actions, scroll-to-bottom, and
attachments:

```tsx
<Chat
  chat={chat}
  placeholder="Ask about your project"
  suggestions={["Summarize this repo", "Find deployment risks"]}
  onSuggestionSelect={(suggestion) => chat.setInput(suggestion.prompt)}
  theme={{
    container: "bg-white text-slate-950",
    message: {
      user: "rounded-lg bg-blue-600 px-4 py-3 text-white",
    },
  }}
  agent={{
    models: [
      { value: "anthropic/claude-sonnet-4-6", label: "Claude Sonnet" },
      { value: "openai/gpt-4o", label: "GPT-4o" },
    ],
  }}
/>;
```

For durable attachments, mount the upload handler behind your app's auth and
point `Chat` at that route:

```ts
// app/api/uploads/route.ts
import { createChatUploadHandler } from "veryfront/chat/uploads";
import { authorizeSession } from "@/lib/auth";

export const maxBodySize = 25 * 1024 * 1024 + 64 * 1024;

export const { POST, GET, DELETE } = createChatUploadHandler({
  // Verify a signed same-origin session cookie. <Chat> does not expose secret
  // bearer credentials to browser code.
  authorize: (request) => authorizeSession(request),
});
```

The authorization callback must return literal `true` to permit a request.
`false` and invalid runtime results such as `undefined` are denied.
The preset sends same-origin cookies automatically. If your route instead
requires an explicit bearer header, compose the headless `useUpload()` hook
with its `headers` option rather than placing a secret token in `Chat` props.

GET requests without an upload ID do not list stored uploads by default. If
every authorized caller can access every upload in the storage backend, set
`allowListing: true` to support a shared uploads list. Do not enable listing
when authorization only proves that the caller belongs to the application.

To change the upload limits, bound the complete multipart request separately
from the file bytes:

```ts
export const maxBodySize = 25 * 1024 * 1024 + 64 * 1024;

export const { POST, GET, DELETE } = createChatUploadHandler({
  authorize,
  maxFileSize: 25 * 1024 * 1024,
  maxBodySize,
});
```

The route export sets the in-process API request limit. The factory option
sets the upload handler's own limit. Set both when you change the multipart
budget; the smaller limit applies.

```tsx
<Chat
  chat={chat}
  uploadApi="/api/uploads"
  attachAccept=".pdf,.docx,.txt"
/>;
```

For local prototypes or intentionally public upload routes, pass
`allowUnauthenticated: true` explicitly.

## Compose a custom layout

Use the composition components when the preset layout is too constrained:

```tsx
// app/page.tsx
"use client";
import { Chat, useChat } from "veryfront/chat";

export default function CustomLayout() {
  const chat = useChat();

  return (
    <Chat.Root chat={chat}>
      <header className="border-b p-4">
        <h1>Assistant</h1>
      </header>
      <Chat.If condition={(ctx) => ctx.isEmpty}>
        <Chat.Empty
          title="What can I help with?"
          suggestions={["Explain React hooks", "Write a regex"]}
          onSuggestionSelect={(suggestion) => chat.setInput(suggestion.prompt)}
        />
      </Chat.If>
      <Chat.MessageList
        messages={chat.messages}
        isLoading={chat.isLoading}
        error={chat.error}
        onRetry={chat.reload}
      />
      <Chat.Input.Root>
        <Chat.Input.Field placeholder="Ask me anything..." />
        <Chat.Input.Toolbar>
          <Chat.Input.Export messages={chat.messages} />
          <Chat.Input.Submit />
        </Chat.Input.Toolbar>
      </Chat.Input.Root>
    </Chat.Root>
  );
}
```

`Chat.Root` shares the session with nested parts. The composer inherits input,
submission and Stop from that context. `Chat.Input.Submit` switches between Send
and Stop. Pass messages and loading state to `Chat.MessageList`; keep the same
session on the root so message parts receive the current streaming status and
message ID. Explicit props override the inherited state when needed.

Pass `error` and `onRetry` to `Chat.MessageList` to end the transcript with the
failed turn's notice; the list scrolls a new failure into view. A
`<Chat.ErrorBanner>` placed outside the list keeps its own centred, padded
column. Pass `layout="inline"` when the surrounding column already provides the
width and padding.

Child transcripts render through the same message parts as parent transcripts.
The renderer consumes child-stream events and snapshots; it does not fetch
transcripts from Studio or Cloud. Keep the default `Message.Content` in custom
message layouts to retain tool and child-agent rendering.

`<Chat.Empty>` renders whatever it is given; it does not hide itself. The preset
`<Chat>` decides when to show its empty state for you, but a custom layout owns
that decision, so gate the empty state on the thread being empty. `<Chat.If>`
reads the nearest `<Chat.Root>`, where `ctx.isEmpty` is true only while
`messages` is empty. Without the gate, the empty state stays mounted below the
conversation once the first message is sent.

The default assistant header shows the agent's avatar and name. To show the
message creation time too, compose `Message.Header` with `Message.Header.Timestamp`:

```tsx
import { Message } from "veryfront/chat";

<Message.Root message={message}>
  <Message.Header>
    <Message.Avatar />
    <Message.Header.Name />
    <Message.Header.Timestamp />
  </Message.Header>
  <Message.Content />
  <Message.Sources />
  <Message.Actions />
</Message.Root>;
```

For a document with a page number, select the source chip under the answer to
open the same passage card as the inline citation. Pass `onSourceClick` to
`Message.Sources` to handle the selection yourself.

## Theming and the token scope

The chat and `veryfront/ui` primitives resolve their `var(--token)` styles
against a **scoped** design-token stylesheet, so the tokens never leak to the
rest of your page. The canonical scope attribute is **`data-vf-ui`**;
`data-vf-chat` is kept as a **compatibility alias** (both are set on every scope
element, and every token rule matches both), so existing selectors keep working.

`<Chat>` establishes the scope for itself. When you compose the primitives
_around_ `<Chat>`, such as a sidebar, header, or uploads panel in your own
shell, wrap that shell in one `ChatThemeScope` so everything inside it is themed:

```tsx
import { ChatThemeScope } from "veryfront/chat";

<ChatThemeScope className="h-screen">
  <AppShell>{/* sidebar + <Chat /> + panels */}</AppShell>
</ChatThemeScope>;
```

If you target the scope from your own CSS or DOM queries, prefer `[data-vf-ui]`.
`[data-vf-chat]` remains supported and will only be removed in a future major
release.

## Add conversation navigation

Wrap the chat and sidebar in a `ConversationsProvider`.
The provider owns the conversation list and persistence; `<ChatSidebar>` and
`<Chat>` both read it from context, so neither needs wiring:

```tsx
"use client";

import { useState } from "react";
import {
  Chat,
  ChatSidebar,
  ConversationsProvider,
  type ConversationStoreError,
} from "veryfront/chat";

export default function ChatApp() {
  const [persistenceError, setPersistenceError] = useState<ConversationStoreError | null>(null);

  return (
    <ConversationsProvider
      storageKey="my-app"
      onError={(error) => setPersistenceError(error)}
    >
      <main>
        {persistenceError && (
          <div role="alert">
            <p>
              Conversation storage {persistenceError.operation}{" "}
              failed. Do not treat the current view as durable until this operation succeeds.
            </p>
            <button
              type="button"
              onClick={() => setPersistenceError(null)}
            >
              Dismiss
            </button>
          </div>
        )}
        <div style={{ display: "flex" }}>
          <ChatSidebar />
          <Chat agentId="assistant" />
        </div>
      </main>
    </ConversationsProvider>
  );
}
```

The default local adapter fails closed. Unavailable, blocked, corrupt, full, or
out-of-bounds storage reports a `ConversationStoreError`; it does not pretend
the operation succeeded or silently switch to memory. The error's `operation`
is `list`, `load`, `save`, `delete`, or `subscribe`.

### Keep conversations ephemeral

Use `memoryConversationStore()` for SSR, short-lived demos, or sensitive
sessions whose transcript must not be written to browser storage. Create the
store once per mounted tree:

```tsx
// app/private-chat/page.tsx
"use client";

import { useState } from "react";
import { Chat, ChatSidebar, ConversationsProvider, memoryConversationStore } from "veryfront/chat";

export default function PrivateChat() {
  const [store] = useState(() => memoryConversationStore());

  return (
    <ConversationsProvider store={store}>
      <main style={{ display: "flex" }}>
        <ChatSidebar />
        <Chat agentId="assistant" />
      </main>
    </ConversationsProvider>
  );
}
```

The memory store is cleared when the tree is discarded or the page reloads.
Do not create a module-level memory store in server-rendered code, because
different requests would share the same store.

Use chat context providers only when nested components need direct state access.
Prefer preset props or composition components first.

## Render Markdown in chat

`veryfront/markdown` presents plain escaped source until a renderer is
installed, so `<Chat>` shows raw Markdown on its own. Every chat starter
scaffolds a renderer in `app/markdown-renderer.tsx` and installs it around
`<Chat>`, so a new project renders assistant answers with no extra setup.

Add the same two pieces to a project without one. Install the parser, pinned to
an exact version: these packages reach the browser through the module pipeline,
where a floating `^` range resolves to whatever is latest at request time.

```bash
npm install --save-exact react-markdown@9.0.3 remark-gfm@4.0.1
```

Then create the renderer and install it for the chat subtree:

```tsx
// app/markdown-renderer.tsx
"use client";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { MarkdownRendererProps } from "veryfront/markdown";

const LINK_REL = "noopener noreferrer nofollow";

/** Allow http(s), mailto, and relative URLs; drop every other scheme. */
function sanitizeUrl(url: string): string {
  // Browsers ignore ASCII spaces and control characters while parsing a
  // scheme, so `java&#9;script:` and ` data:` navigate exactly like the bare
  // scheme does. Match against a copy with those characters removed so an
  // obfuscated scheme is recognised and dropped.
  const probe = Array.from(url)
    .filter((char) => char > " " && char !== "\u007f")
    .join("");
  if (/^(https?|mailto):/i.test(probe)) return url;
  return /^[a-z][a-z0-9+.-]*:/i.test(probe) ? "" : url;
}

export function MarkdownRenderer({ source, components }: MarkdownRendererProps): React.JSX.Element {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={sanitizeUrl}
      components={{
        ...components,
        a: ({ href, children }) => (
          <a href={href || undefined} target="_blank" rel={LINK_REL}>
            {children}
          </a>
        ),
        // Auto-loading images would let an injected answer beacon to arbitrary
        // hosts. Render inert text, not an anchor: Markdown allows a linked
        // image (`[![alt](src)](href)`), and an anchor here would nest inside
        // that link, which is invalid HTML and breaks hydration.
        img: ({ src, alt }) => (
          <span title={typeof src === "string" ? src : undefined}>{alt || "image"}</span>
        ),
      }}
    >
      {source}
    </ReactMarkdown>
  );
}
```

Assistant answers are untrusted input: a prompt-injected or retrieved document
can plant Markdown images and links that point at attacker-controlled URLs. The
URL policy above keeps only http(s), mailto, and relative URLs, renders images
as inert text instead of auto-loading remote beacons, and opens links in a new
tab without leaking the opener or referrer. Keep an equivalent policy in any
renderer you swap in.

```tsx
// app/page.tsx
"use client";
import { Chat } from "veryfront/chat";
import { MarkdownRendererProvider } from "veryfront/markdown";
import { MarkdownRenderer } from "./markdown-renderer.tsx";

export default function ChatPage() {
  return (
    <MarkdownRendererProvider renderer={MarkdownRenderer}>
      <Chat agentId="assistant" />
    </MarkdownRendererProvider>
  );
}
```

Forward `components` to the parser so chat can turn citation markers into page chips.
Hover over or tap a chip to read the cited passage. A marker such as `[1, 2]`
opens one card with controls to page through both passages. Chat leaves the
marker as text until all its sources arrive. Markers in links and code stay literal.

The provider covers assistant answers and reasoning. Chat applies prose styles
to the renderer's output so it matches the rest of the interface.

Your renderer owns parsing, sanitization, and link policy. To add syntax
highlighting, tables, or math, extend it with the remark and rehype plugins you
want rather than changing anything in chat.

## Present Markdown source safely

`veryfront/markdown` is the dependency-free Markdown boundary used by chat
surfaces. Without an installed rich renderer, it preserves the exact source in
an escaped `<pre><code>` element. This is useful when source visibility matters
more than semantic formatting:

````tsx
import { Markdown } from "veryfront/markdown";

const answer = [
  "# Deployment result",
  "",
  "| Check | Result |",
  "| --- | --- |",
  "| Tests | Passed |",
  "",
  "```ts",
  "const release = await deploy();",
  "```",
].join("\n");

export default function Result() {
  return <Markdown>{answer}</Markdown>;
}
````

The default does not claim that CommonMark, GFM, highlighting, or diagrams were
rendered. It emits no Markdown-authored links, images, or raw HTML, and the
escaped source is present in server HTML.

### Install a semantic renderer

Semantic Markdown is an explicit extension capability. Select a trusted
extension or application adapter that implements `MarkdownRendererProps`, then
install its component for the relevant subtree. In this example,
`ProjectMarkdownRenderer` comes from that adapter:

```tsx
import { Markdown, MarkdownRendererProvider } from "veryfront/markdown";
import { ProjectMarkdownRenderer } from "./project-markdown-renderer.tsx";

export default function Result() {
  return (
    <MarkdownRendererProvider renderer={ProjectMarkdownRenderer}>
      <Markdown>{answer}</Markdown>
    </MarkdownRendererProvider>
  );
}
```

The per-instance `renderer` prop takes precedence over the provider. Pass
`renderer={null}` when a nested surface must display plain source even though
an ancestor installed a renderer.

Parser-dependent options are forwarded only after a renderer has been selected.
For example, replace fenced-code rendering without changing the renderer used
for the rest of the document:

```tsx
<MarkdownRendererProvider renderer={ProjectMarkdownRenderer}>
  <Markdown
    renderCodeBlock={({ language, code }) => (
      <pre data-language={language}>
        <code>{code}</code>
      </pre>
    )}
  >
    {answer}
  </Markdown>
</MarkdownRendererProvider>;
```

Use `components` to pass framework-neutral element overrides to the selected
renderer:

```tsx
<MarkdownRendererProvider renderer={ProjectMarkdownRenderer}>
  <Markdown
    components={{
      a: ({ href, children }) => <a href={href}>{children}</a>,
    }}
  >
    {"Review the [Markdown section](#present-markdown-source-safely)."}
  </Markdown>
</MarkdownRendererProvider>;
```

The extension owns parsing, sanitization, unsafe link protocols, image policy,
highlighting, and diagram security. Configure parser-specific `remarkPlugins`
or `rehypePlugins` on that extension, not on core `Markdown`; removed or unknown
core props are rejected instead of ignored. Renderer failures propagate, so
handle them with an application error boundary when recovery is required.
Never derive plugin lists from untrusted input, and bound untrusted source size
before rendering.

## Tool results in follow-up requests

Message preparation keeps collection results (`{ data: [...] }`) and objects with
a root resource ID or a direct array of resource records, up to 4,096 output characters, from the preceding user
turn. Request, tool-call, trace, span and correlation IDs alone do not qualify. This preserves resource IDs and continuation tokens for follow-up requests. Older or larger results
still use the existing history compaction and overall token budget. Refetch a
resource when the retained context no longer identifies it.

## Verify it worked

Run `veryfront dev` and open the page that renders the chat UI:

- The composer renders and accepts input.
- A submitted message streams tokens from `/api/ag-ui`.
- The preset renders its default controls.
- Custom layouts keep the message list and composer wired to the same AG-UI
  stream.
- In a custom layout, the empty state disappears after the first message is
  sent and does not reappear below the conversation.
- A persisted conversation remains in the sidebar after a page reload.
- A conversation persistence failure renders an alert with the failed
  operation.
- A chat using `memoryConversationStore()` starts empty after a page reload.
- Standalone Markdown source is escaped and readable in the initial server
  HTML; an injected renderer is used only in the subtree where it is installed.
- An assistant answer containing a list or a heading renders as formatted
  Markdown, not raw Markdown source, and the browser console reports no
  missing-Markdown-renderer warning.

If the assistant response is empty, check the dev-server log for provider or
agent errors and confirm the AG-UI route is mounted.

If the page shows "This chat isn't available right now." with a disabled
composer, no agent can answer the chat: `GET /api/agents/<id>` and the AG-UI
route both answer `404` with `Agent not found`. The browser console names the
id. Use the id of an agent the project defines, in both the page and the AG-UI
route, then reload the page.

## Next

- [Chat hooks](./chat-hooks.md): Use headless chat state
- [Memory and streaming](./memory-and-streaming.md): Configure agent memory and streaming

## Related

- [veryfront/chat](../api-reference/veryfront/chat.md): Chat components and hooks
- [veryfront/markdown](../api-reference/veryfront/markdown.md): Markdown props
  and renderer extension points
- [veryfront/agent](../api-reference/veryfront/agent.md): Agent route helpers
