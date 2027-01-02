---
title: "Memory and streaming"
description: "Conversation memory strategies and streaming responses."
order: 180
---

Agents are stateless by default: each `stream()` / `generate()` call gets the
messages the client sends, and nothing else. Because nothing is shared between
calls, you can safely reuse one agent instance across concurrent runs. Fanning
out per-item reviews or classifications over a shared instance keeps every run
isolated. Configure `memory` to keep history across direct calls. For an HTTP
route, use `createAgUiHandler` and send the full conversation with each request.

Memory configuration is independent of model selection, so these examples omit
`model` to use the Cloud default (`mistral/mistral-small-2503`) with hosted context,
or `openai/gpt-5.4-mini` with direct credentials.

## Prerequisites

- An agent in `agents/` (see [Agents](./agents.md)).
- An AG-UI route (see [API routes](./api-routes.md) for the
  `createAgUiHandler("assistant")` pattern).
- A storage backend if you choose `conversation` memory; the default in-memory
  driver is fine while developing.

## Choose a memory mode

With `memory` enabled, direct calls to `agent.stream()` and `agent.generate()`
share **one conversation** on the instance. Use the same instance for successive
turns in a single chat. For independent items processed in parallel with these
methods, create a fresh agent per item or leave memory disabled.

Request handlers work differently. `createAgUiHandler`, `createAgUiRuntimeHandler`
and `agent.respond()` run every request on its own memory, seeded only with the
messages that request sends. Overlapping requests never see each other's
messages, and a `threadId` alone does not carry history between requests: the
client sends the whole conversation each time.

If your route calls `stream()` or `generate()` directly on one agent instance
with memory enabled, all visitors share one conversation. To keep conversations
separate, use a request handler or an agent without configured memory.

Each agent tool call, workflow step, loop iteration, eval example, eval repetition
and local agent trigger run starts with fresh memory. Pass all required instructions
with each call. If a step needs earlier output, include it in the step's input or
context.

For agents created with `agent()` and memory enabled, these framework calls use
the runtime configured at creation. Replacing `generate` or `stream` on the
instance affects direct calls only. Use agent middleware to customize
behavior across both kinds of calls.

To keep the
stateless default explicitly (for a single-shot agent that should never persist
history), set `enabled: false`:

```ts title="agents/assistant.ts"
import { agent } from "veryfront/agent";

export default agent({
  system: "You are a one-shot classifier.",
  memory: { type: "conversation", enabled: false }, // never persists across calls
});
```

### Buffer memory

Keeps the last N messages. Simple and predictable:

```ts
// agents/assistant.ts
import { agent } from "veryfront/agent";

export default agent({
  id: "assistant",
  system: "You are a helpful assistant.",
  memory: {
    type: "buffer",
    maxMessages: 50,
  },
});
```

### Conversation memory

Sliding window based on token count. Drops the oldest messages when the limit is
reached:

```ts
export default agent({
  system: "You are a helpful assistant.",
  memory: {
    type: "conversation",
    maxTokens: 4000,
  },
});
```

### Summary memory

Automatically summarizes older messages to fit more context into fewer tokens:

```ts
export default agent({
  system: "You are a research assistant.",
  memory: {
    type: "summary",
  },
});
```

When the conversation grows long, the agent compresses older messages into a
summary while keeping recent messages intact.

Response-cache middleware skips stateful agents. Each turn must use the current
conversation and persist its assistant reply. Stateless agents can reuse cached
responses.

### Share selected values across conversations

Use `memory.slots` to share a preference without sharing the conversation.
Create a fresh agent for each conversation and reuse the provider. Choose the
scope in trusted application code. Every caller of that agent can use values
in its scope. The scope type (`user`, `team`, `channel`, or `project`) and key
together identify the stored values.

```ts
import { createEphemeralAgent, InMemorySlotProvider } from "veryfront/agent";

const provider = new InMemorySlotProvider();
const scope = { type: "team", key: "design" } as const;

function startConversation() {
  return createEphemeralAgent({
    system: "Use the team's saved report format when available.",
    memory: {
      type: "conversation",
      slots: {
        provider,
        scope,
        capture: ({ input }) =>
          input === "Use bullet points"
            ? { name: "format", value: "bullet points" }
            : undefined,
      },
    },
  });
}

await startConversation().generate({ input: "Use bullet points" });
await startConversation().generate({ input: "Summarize the design review" });
await provider.delete(scope, "format");
```

Before inference, `generate()` and `stream()` include the values from
`provider.list(scope)` as user-level data. After a successful turn, `capture`
receives the final user input text and the reply text as `input` and `output`.
Return a named value to write or `undefined` to keep the current values.
Omit `capture` for read-only access. Omit `slots` or set `memory.enabled` to
`false` to disable both hooks.

A resumed stream reads the current values. The runtime keeps the recalled
message out of conversation history, pause checkpoints and response messages.

The agent checks a proposed update with its input validator before writing.
If validation rejects the update, the previous value stays in place. If
capture or storage fails, the agent logs a warning and returns the completed
reply. Wait for the reply or consume the full stream before starting a turn
that depends on the update. Overlapping turns can read earlier values.

If a value written directly to the provider fails input validation on recall,
the turn stops before inference. Delete or replace that value before retrying.

`InMemorySlotProvider` keeps values in one process for the lifetime of the
provider. Use `provider.read(scope, name)` to read a value and
`provider.write(scope, { name, value })` to set or replace it.
`clearMemory()` clears conversation history. Use `provider.delete(scope, name)`
to remove a slot.

### Validate conversation history

Load conversation history on the server for the signed-in user. Validate new input before adding it with `getMemory().add()`, and keep user input separate from stored assistant and tool messages.

For violations detected in assembled provider instructions, `onViolation`
receives `[REDACTED]` as `content`. This keeps trusted system and historical text
out of callback-based audit logs. The violation type and reason remain available.

### Custom memory transactions

When transactional input validation or provider admission is enabled, your custom
`Memory` backend must implement `beginTransaction(): Promise<MemoryTransaction>`.
Provider admission includes hosted models with served catalog limits, tool-exposure
checkpoint persistence, and manual pause support. Input stays staged until the
request passes validation and its exposure checkpoint is persisted, or a pause is
acknowledged. A pre-dispatch failure rolls back the staged input. Veryfront rejects
an unsupported backend before writing input. Configured conversation, buffer,
summary, and stateless memory need no changes. Direct-provider turns without these
admission requirements or transactional validators retain the existing custom-memory
interface.

Import the `Memory` and `MemoryTransaction` types from `veryfront/agent`. Your
transaction must provide these methods:

- `getMessages()` reads a stable snapshot plus this transaction's staged messages.
- `add(message)` stages caller input, assistant replies, and tool results and
  applies your retention or summarization policy to that view. It must not publish
  those messages to shared storage.
- `commit()` atomically checks that the snapshot is still current and publishes
  the validated view. If another operation added messages, cleared history, or
  otherwise changed the snapshot, reject without publishing. A later attempt
  must take a fresh snapshot and validate again.
- `rollback()` discards only this transaction's staged work and releases its
  resources. It must preserve concurrent additions and clears, including after
  a failed `add()` or `commit()`.

Make commit and rollback idempotent. Use a database transaction or an atomic
version check in your storage backend. Ensure version checks detect clears even
when history returns to the same content. Do not implement rollback by calling
`clear()` and replaying an earlier snapshot: that can resurrect deleted history
or overwrite concurrent messages. Surface storage and rollback errors instead
of reporting success.

Veryfront keeps the transaction open through every provider validation in the
turn. A later validation failure rolls back the staged turn. Commit runs after
the turn finishes validation, so concurrent storage changes can reject commit
even after the provider has produced output.

For built-in stateful memory, a direct `getMemory().add()` or
`getMemory().clear()` during an active validated turn also rejects commit.
Rollback removes the rejected turn and preserves your concurrent memory changes.

Memory projection validation checks newly merged message groups after trimming.
Unchanged retained groups keep their previous validation status.

Validated turns on one stateful agent runtime run sequentially until commit or
rollback finishes. Your delegation graph must not call back into an ancestor
runtime with an active validated turn. Veryfront rejects that cycle before it
waits on memory, so the cycle cannot block later turns. Independent concurrent
calls still wait for their turn normally.
Cancelling a queued turn stops that request without persisting its input. Later
turns still wait for the active turn to finish.

The standalone `RedisMemory` class does not currently implement this transaction
capability. If you connect it to transactional agent validation through a custom
adapter, that adapter must supply atomic transactions. Its existing standalone
`add()`, `getMessages()`, and `clear()` methods remain unchanged.

### Distributed memory

Agent configuration currently supports `conversation`, `buffer`, and
`summary` memory. These stores belong to one agent runtime instance. Do not use
`memory: { type: "redis" }`: the agent configuration schema does not wire that
type into `agent()` memory construction, so it is rejected at validation. The
`RedisMemory` class and `createRedisMemory()` remain available from
`veryfront/agent` for programmatic use. For multi-instance deployments, keep a
conversation on one runtime instance, construct a Redis-backed memory manually,
or persist and restore the conversation outside the agent.

## Memory operations

Access the instance's shared memory programmatically in API routes. Requests
served by `createAgUiHandler` use their own memory, so they do not appear here:

```ts
// app/api/ag-ui/route.ts
import { createAgUiHandler, getAgent } from "veryfront/agent";

export const POST = createAgUiHandler("assistant");

export async function DELETE() {
  const agent = getAgent("assistant");
  if (!agent) throw new Error("Agent not found: assistant");
  await agent.clearMemory();
  return new Response(null, { status: 204 });
}

export async function GET() {
  const agent = getAgent("assistant");
  if (!agent) throw new Error("Agent not found: assistant");
  const messages = await agent.getMemory();
  const stats = await agent.getMemoryStats();
  return Response.json({ messages, stats });
}
```

`getMemoryStats()` returns:

```ts
const stats = {
  totalMessages: 24,
  estimatedTokens: 3200,
  type: "buffer",
};
```

## Native run events

Veryfront emits native AG-UI events for tool status, input requests, child-run
status, citations, and attachments. Live SSE frames carry names such as
`ChildRunStatusChanged`; durable records use `CHILD_RUN_STATUS_CHANGED`. Readers
also accept the earlier `Custom` events. Tool-status frames can omit the tool name
or set it to `null`; the chat decoder preserves the status in either case. Native
event payloads reserve `type`, `elapsedMs`, and `emittedAt` for transport metadata.
Put application timing data in nested fields.

The public `buildInvokeAgentChildRunLifecycleCustomEvent` and
`buildInvokeAgentChildRunProgressEvents` helpers retain the `{ type: "CUSTOM",
name, value }` lifecycle shape. Their schemas and publisher callbacks keep that
contract. Veryfront converts these lifecycle events to native records when it
prepares them for durable publication.

An oversized tool-status, input-request, or child-run record becomes a
`conversation-run-event-omitted` marker. The marker records the original event
type and tool call ID when available; it does not retain the oversized payload.
You must keep lifecycle payloads within the run event size limit to preserve their
full content in stored history.

## Streaming

### Server-side streaming

Use `createAgUiHandler()` for chat UI routes. It validates the request, invokes
the agent, and returns AG-UI SSE that Veryfront chat hooks and standard AG-UI
clients such as `HttpAgent` from `@ag-ui/client` can read. `threadId` can be any
string of 1 to 256 characters.

```ts
// app/api/ag-ui/route.ts
import { createAgUiHandler } from "veryfront/agent";

export const POST = createAgUiHandler("assistant");
```

Use `agent.stream()` directly only when you are building a custom transport or
non-chat streaming surface.

### Persisting finished conversations

Pass `onComplete` to persist the finalized conversation server-side after a
successful run. It is the counterpart to the client-side `useConversationChat` path.
Provide `saveTurn` in `lib/conversations.ts` using your storage backend. It accepts the thread ID and input/output message arrays and returns a promise after saving them.

The callback fires once, only on success, after the stream is flushed and closed:

```ts title="app/api/ag-ui/route.ts"
import { createAgUiHandler } from "veryfront/agent";
import assistant from "../../../agents/assistant.ts";
import { saveTurn } from "../../../lib/conversations.ts";

export const POST = createAgUiHandler({
  agent: assistant,
  onComplete: async ({ threadId, messages, inputMessages, response }) => {
    // `messages` is the finalized assistant turn; `inputMessages` is what was
    // sent. Persist however you like, with no need to rebuild it from the stream.
    await saveTurn({ threadId, input: inputMessages, output: messages });
  },
});
```

`onComplete` does **not** fire when the run errors or when the client
disconnects before the stream finishes. A rejected callback is caught and logged
rather than rethrown. For `createAgUiRuntimeHandler`, the same finalized
`messages` (and full `response`) arrive on the `onFinish` lifecycle context.

### Saving chats on the server

Set `durable` to save the chats of a route and to finish each reply even when the browser leaves.
Export the same handler for all three methods:

```ts title="app/api/ag-ui/route.ts"
import { createAgUiHandler } from "veryfront/agent";

const chat = createAgUiHandler("assistant", { durable: true });

export const POST = chat;
export const GET = chat;
export const DELETE = chat;
```

This works in a production deployment on Veryfront Cloud, and in `veryfront dev` with a linked
project. In `veryfront dev`, your agent runs on your computer, and the chats and runs appear in
Studio. Those chats do not move to the deployed app. Any other server answers HTTP 501 and does not
run the agent.

Name the agent by its ID, as above. A deployed app cannot save the chats of an agent object that the
route creates. A reply of a deployed app can take up to five minutes.

The server takes only the new user message from a request and reads the earlier messages from the
saved chat. Give each chat its own `threadId`:

```tsx
const chat = useChat({ body: { threadId } });
```

`useChat` does not load saved messages yet. Read them from the route:

| Request             | Answer                                                                       |
| ------------------- | ---------------------------------------------------------------------------- |
| `GET`               | The chats. Continue a long list with `cursor`.                               |
| `GET ?threadId=`    | One chat with its messages, and `activeRunId` while a reply runs.            |
| `GET ?runId=`       | The events of a reply from its start, or after the event in `Last-Event-ID`. |
| `DELETE ?runId=`    | Stops a reply. Closing the page does not stop it.                            |
| `DELETE ?threadId=` | Stops the reply and deletes the chat.                                        |

These requests use the `threadId` from the list, which Veryfront creates. A `POST` also accepts the
ID that your page chose. A chat answers one message at a time. A `POST` during a reply gets HTTP
409 with the `runId` of that reply.

Each signed-in user of your app can reach only their own chats. Without a sign-in, a random
cookie gives each browser its own chats. They are lost when the visitor deletes the cookie.

`durable` cannot be combined with `beforeStream` or with tools from the browser. If you wrap the
handler, pass it both arguments of your route, because the second one carries the signed-in user.

### Client-side consumption

The `useChat` hook handles the streaming protocol automatically:

```tsx
"use client";
import { useChat } from "veryfront/chat";

export default function ChatPage() {
  const {
    messages,
    input,
    handleInputChange,
    handleSubmit,
    isLoading,
  } = useChat();

  return (
    <div>
      {messages.map((m) => (
        <div key={m.id}>
          {m.parts.map((p) => p.type === "text" ? p.text : null)}
        </div>
      ))}
      <form onSubmit={handleSubmit}>
        <input value={input} onChange={handleInputChange} disabled={isLoading} />
      </form>
    </div>
  );
}
```

### Reading run events

A run's durable event log is available from the Veryfront API. Every row
carries a catalogued `event_type`, a `payload` named by that type, and a span
envelope (`run_id`, `event_class`, `span_id`, `parent_span_id`, `turn_id`,
`origin_event_type`, `origin_custom_name`, `unrecoverable_fields`). No typed
row uses `event_type: "CUSTOM"`.

The typed contract is the only one, on every surface: the run-scoped route,
the conversation-scoped events route, GraphQL `listRunEvents`, the agent platform
`veryfront__list_run_events` tool, and the SSE streams. Do not send a `format`
query parameter. `format=typed` is deprecated: the API accepts and ignores it.
Any other value, including `format=raw`, is refused.

The `veryfront/run-events` module owns the reader's half of that contract, so
you do not restate the vocabulary or the payload shapes in your own code:

```ts
import { register, tryResolve } from "veryfront/extensions/contracts";
import { createZodAdapter } from "@veryfront/ext-schema-zod";
import {
  isRunEventType,
  parseTypedRunEventRow,
  RUN_EVENT_PAYLOAD_SCHEMAS,
} from "veryfront/run-events";

// Register a validator only when nothing has (details below the export
// list): outside a Veryfront app this installs the Zod adapter, inside one
// it keeps the validator bootstrap owns.
if (!tryResolve("SchemaValidator")) {
  register("SchemaValidator", createZodAdapter());
}

const apiUrl = "https://api.veryfront.example";
const runId = "<RUN_ID>";
const token = "<TOKEN>";

const response = await fetch(
  `${apiUrl}/runs/${runId}/events`,
  { headers: { Authorization: `Bearer ${token}` } },
);
const body = await response.json() as { data: unknown[] };

for (const raw of body.data) {
  const row = parseTypedRunEventRow(raw);
  if (!isRunEventType(row.event_type)) {
    console.log(row.event_type, row.span_id, row.payload); // a type this build predates
    continue;
  }
  // The sixteen control-plane `AGENT_RUN_*` types have no payload schema (see
  // "What the module exports" below), so look one up rather than assume one
  // exists, and render the already-validated payload as-is when it does not.
  const schema = RUN_EVENT_PAYLOAD_SCHEMAS[row.event_type];
  const result = schema?.().safeParse(row.payload);
  console.log(row.event_type, row.span_id, result?.success ? result.data : row.payload);
}
```

Render or pass through every row rather than filtering to the ones with a
payload schema: skipping unmatched rows would silently drop the control-plane
types below, and the durable log has no "irrelevant" row to discard.

What the module exports:

- `RUN_EVENT_TYPES`, `isRunEventType`, and `RUN_EVENT_CLASSES` for the
  catalogued vocabulary, and `getRunEventClass` to tell a self-contained
  `fact` from an order-dependent `delta`.
- `toRunEventWireName` and `fromRunEventWireName` to move between a stored
  type such as `URL_CITED` and the SSE wire name `UrlCited`.
- `getRunEventEnvelopeSchema`, `getTypedRunEventRowSchema`, and
  `parseTypedRunEventRow` for the row itself. The conversation-scoped surfaces
  (GraphQL, MCP, and the conversation events route) serve the same
  `payload`-keyed row. `getConversationTypedRunEventRowSchema` reads `payload`
  as canonical. Read `payload` rather than the deprecated `event` alias.
- One payload schema per type, such as `getUrlCitedPayloadSchema`, plus
  `RUN_EVENT_PAYLOAD_SCHEMAS` to look one up by type at runtime. The exception
  is the sixteen control-plane `AGENT_RUN_*` types: the API owns their shape
  and sanitizes it before a reader ever sees it, so `RUN_EVENT_PAYLOAD_SCHEMAS`
  has no entry for them and `row.payload` is already the value to use.

Every schema is lazy and materializes through the registered `SchemaValidator`
contract. Inside a Veryfront app, bootstrap registers it before handlers run.
Anywhere else, including a browser bundle that reads run events directly,
register one yourself before the first `get*Schema()` call or
`parseTypedRunEventRow`:

```ts
import { register, tryResolve } from "veryfront/extensions/contracts";
import { createZodAdapter } from "@veryfront/ext-schema-zod";

if (!tryResolve("SchemaValidator")) {
  register("SchemaValidator", createZodAdapter());
}
```

`register` replaces whatever is registered, so the `tryResolve` gate is what
makes this safe to paste into an app that already owns a validator: it installs
the adapter only when nothing has. The module ships no fallback validator: with nothing
registered, a getter throws an error naming the `SchemaValidator` contract and
this registration call.

`event_type` is validated as a non-empty string, not as the closed catalog, so
a type the API adds after your build still parses. Narrow it with
`isRunEventType` when you need the closed set, and ignore what you do not
handle. Do the same for the wire names on a stream: advance the durable cursor
for every frame that carries an id, including the ones you do not render.

Eight of these types come from the Veryfront Code runtime itself:
`TOOL_CALL_STATUS_CHANGED`, `INPUT_REQUEST_CREATED`, `INPUT_REQUEST_UPDATED`,
`CHILD_RUN_STATUS_CHANGED`, `URL_CITED`, `DOCUMENT_CITED`, `FILE_ATTACHED`, and
`RUNTIME_EVENT_RECORDED`. `NATIVE_RUN_EVENT_TYPES` lists them.

### Non-streaming generation

For a complete response without streaming, use [server-side generation](./agents.md#non-streaming-response). The same configured memory behavior applies.

## Verify it worked

Send a first message, then a second request that carries the whole
conversation, and confirm the second response uses the first message. The
handler does not look up earlier requests by `threadId`, so the client resends
the history. With `curl`:

```bash
THREAD=$(uuidgen)
curl -s http://localhost:3000/api/ag-ui \
  -H "Content-Type: application/json" \
  -H "Cookie: __Host-vf_csrf=local-check" \
  -H "x-csrf-token: local-check" \
  -d "{\"threadId\":\"$THREAD\",\"messages\":[{\"id\":\"1\",\"role\":\"user\",\"parts\":[{\"type\":\"text\",\"text\":\"My name is Sam.\"}]}]}"
curl -s http://localhost:3000/api/ag-ui \
  -H "Content-Type: application/json" \
  -H "Cookie: __Host-vf_csrf=local-check" \
  -H "x-csrf-token: local-check" \
  -d "{\"threadId\":\"$THREAD\",\"messages\":[{\"id\":\"1\",\"role\":\"user\",\"parts\":[{\"type\":\"text\",\"text\":\"My name is Sam.\"}]},{\"id\":\"2\",\"role\":\"user\",\"parts\":[{\"type\":\"text\",\"text\":\"What is my name?\"}]}]}"
```

The second response should mention "Sam". For streaming, watch the SSE output:
tokens arrive incrementally rather than in one chunk.

## Related

- [Agent API](../api-reference/veryfront/agent.md): Memory configuration and handlers.
