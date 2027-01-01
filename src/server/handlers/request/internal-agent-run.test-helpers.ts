import type { Agent, AgentResponse } from "#veryfront/agent";
import { type Tool } from "#veryfront/tool";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import type { HandlerContext } from "#veryfront/types";
import { base64urlEncode, base64urlEncodeBytes } from "#veryfront/utils/base64url.ts";
import {
  type ApplicationErrorContext,
  setApplicationErrorReporter,
} from "#veryfront/observability/application-errors.ts";
import {
  _resetShimForTests,
  type AttributeValue,
  setGlobalTracerProvider,
  type Span,
  type Tracer,
} from "#veryfront/observability/tracing/api-shim.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";

export type CapturedApplicationError = {
  error: unknown;
  context: ApplicationErrorContext;
};

/** Install a recording application-error reporter. Call restore() in a finally. */
export function stubApplicationErrorReporter(): {
  captures: CapturedApplicationError[];
  restore(): void;
} {
  const captures: CapturedApplicationError[] = [];
  setApplicationErrorReporter({
    capture: (error, context) => {
      captures.push({ error, context });
      return "test-event-id";
    },
    flush: () => Promise.resolve(true),
  });
  return { captures, restore: () => setApplicationErrorReporter(undefined) };
}

type RecordedSpan = { name: string; attributes: Record<string, unknown>; status?: number };

/**
 * A tracer that records attributes in memory. It needs no OpenTelemetry SDK, so the
 * helper also runs under Bun, where the SDK's `npm:` packages do not resolve.
 */
function createRecordingTracer(finished: RecordedSpan[]): Tracer {
  let nextSpanId = 0;
  const startSpan = (name: string, options?: { attributes?: Record<string, AttributeValue> }) => {
    const recorded: RecordedSpan = { name, attributes: { ...options?.attributes } };
    const spanId = (++nextSpanId).toString(16).padStart(16, "0");
    const span: Span = {
      setAttribute(key, value) {
        recorded.attributes[key] = value;
        return span;
      },
      setAttributes(attrs) {
        Object.assign(recorded.attributes, attrs);
        return span;
      },
      setStatus({ code }) {
        recorded.status = code;
        return span;
      },
      recordException() {},
      addEvent: () => span,
      end() {
        finished.push(recorded);
      },
      spanContext: () => ({ traceId: "1".padStart(32, "0"), spanId, traceFlags: 1 }),
      updateName() {},
    };
    return span;
  };
  return {
    startSpan,
    startActiveSpan: (() => {
      throw new Error("startActiveSpan is not used by withSpan");
    }) as Tracer["startActiveSpan"],
  };
}

/**
 * Run `fn` inside an active span standing in for routing.registry.execute. Returns the
 * attributes of the first span to finish: the stand-in, or a registry span `fn` opened.
 */
export async function withRecordedActiveSpan<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; attributes: Record<string, unknown>; spans: RecordedSpan[] }> {
  const finished: RecordedSpan[] = [];
  const tracer = createRecordingTracer(finished);
  setGlobalTracerProvider({ getTracer: () => tracer });

  try {
    const result = await withSpan("routing", () => fn());
    return { result, attributes: { ...finished[0]?.attributes }, spans: finished };
  } finally {
    _resetShimForTests();
  }
}

const encoder = new TextEncoder();

function encodePem(label: string, der: ArrayBuffer): string {
  const base64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  const lines = base64.match(/.{1,64}/g) ?? [base64];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

async function sha256Base64url(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(body));
  return base64urlEncodeBytes(new Uint8Array(digest));
}

// Match the verifier's host clock while workflow tests independently fake time.
const signingDateNow = Date.now;

export async function createControlPlaneSignature(
  body: string,
  overrides: Partial<{
    audience: string;
    projectId: string;
    requestMethod: string;
    requestPath: string;
    requestId: string;
    surface: "studio" | "channels" | "a2a" | "mcp";
  }> = {},
): Promise<{ jws: string; publicKeyPem: string }> {
  const keyPair = await crypto.subtle.generateKey(
    "Ed25519",
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const publicKeyDer = await crypto.subtle.exportKey("spki", keyPair.publicKey);
  const publicKeyPem = encodePem("PUBLIC KEY", publicKeyDer);
  const now = Math.floor(signingDateNow() / 1000);

  const header = base64urlEncode(JSON.stringify({ alg: "EdDSA", typ: "JWT" }));
  const payload = base64urlEncode(JSON.stringify({
    iss: "veryfront-api",
    aud: overrides.audience ?? "demo-project",
    sub: overrides.requestId ?? "run-1",
    surface: overrides.surface ?? "studio",
    project_id: overrides.projectId ?? "proj-1",
    request_hash: await sha256Base64url(body),
    request_method: overrides.requestMethod ?? "POST",
    request_path: overrides.requestPath ??
      `/api/control-plane/runs/${overrides.requestId ?? "run-1"}/stream`,
    iat: now,
    exp: now + 60,
  }));

  const signingInput = encoder.encode(`${header}.${payload}`);
  const signature = await crypto.subtle.sign("Ed25519", keyPair.privateKey, signingInput);

  return {
    publicKeyPem,
    jws: `${header}.${payload}.${base64urlEncodeBytes(new Uint8Array(signature))}`,
  };
}

/** Scope the verification key to a single signed request, including the proxy's project check. */
export async function withSignedControlPlaneRequest<T>(
  url: URL,
  project: { audience: string; projectId: string },
  send: (request: Request) => Promise<T>,
): Promise<T> {
  const { jws, publicKeyPem } = await createControlPlaneSignature("", {
    ...project,
    requestPath: url.pathname,
  });
  const request = new Request(url, {
    method: "POST",
    headers: { "x-token": "internal-token", "x-veryfront-control-plane-jws": jws },
  });
  return withEnv({ CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem }, () => send(request));
}

export function createCtx(publicKeyPem?: string): HandlerContext {
  const ctx = {
    projectDir: "/project",
    adapter: {
      env: {
        get: (key: string) =>
          key === "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY" ? publicKeyPem : undefined,
      },
      fs: {},
    },
    securityConfig: null,
    projectSlug: "demo-project",
    projectId: "proj-1",
    isLocalProject: false,
  };
  return ctx as HandlerContext & typeof ctx;
}

/**
 * A context whose project filesystem cannot be opened, as when the forwarded credential
 * cannot read the project. Run control must not depend on it.
 */
export function createCtxWithUnreadableProject(publicKeyPem?: string) {
  const projectContexts: string[] = [];
  const ctx = createCtx(publicKeyPem);
  (ctx.adapter as { fs: unknown }).fs = {
    isMultiProjectMode: () => true,
    isContextualMode: () => false,
    isFixedProjectMode: () => false,
    runWithContext: (slug: string) => {
      projectContexts.push(slug);
      return Promise.reject(new Error("API request failed: 404 Not Found"));
    },
  };
  return { ctx: { ...ctx, proxyToken: "forwarded-token" } as HandlerContext, projectContexts };
}

export function createAgent(id = "agent-1"): Agent {
  return {
    id,
    config: {
      id,
      system: "You are helpful.",
      model: "anthropic/claude-sonnet-4-6",
    } as Agent["config"],
    generate: async () => ({}) as never,
    stream: async () => ({ toDataStreamResponse: () => new Response() } as never),
    respond: async () => new Response(),
    getMemory: () => ({} as never),
    getMemoryStats: async () => ({
      totalMessages: 0,
      estimatedTokens: 0,
      type: "conversation",
    }),
    clearMemory: async () => {},
  };
}

export function createAgentWithConfig(
  id = "agent-1",
  configOverrides: Record<string, unknown> = {},
): Agent {
  return {
    ...createAgent(id),
    config: {
      id,
      system: "You are helpful.",
      model: "anthropic/claude-sonnet-4-6",
      ...configOverrides,
    } as Agent["config"],
  };
}

export function encodeDataStreamEvent(payload: Record<string, unknown>): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

export function createInjectedToolRuntime(toolName: string, toolCallId: string, result: unknown) {
  return (_agent: Agent, mergedTools: Agent["config"]["tools"]) => ({
    async stream(
      _messages: Array<Record<string, unknown>>,
      _context?: Record<string, unknown>,
      callbacks?: { onFinish?: (response: AgentResponse) => void },
    ) {
      const tool = mergedTools && mergedTools !== true
        ? mergedTools[toolName] as Tool | boolean | undefined
        : undefined;
      if (!tool || tool === true) {
        throw new Error(`Injected tool "${toolName}" was not available`);
      }

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(
            encodeDataStreamEvent({ type: "message-start", messageId: "assistant-1" }),
          );
          controller.enqueue(encodeDataStreamEvent({
            type: "data",
            data: {
              model: "anthropic/claude-sonnet-4-6",
              inferenceMode: "cloud",
            },
          }));
          controller.enqueue(
            encodeDataStreamEvent({ type: "reasoning-start", id: "reasoning-1" }),
          );
          controller.enqueue(
            encodeDataStreamEvent({
              type: "reasoning-delta",
              id: "reasoning-1",
              delta: "Thinking through the change.",
            }),
          );
          controller.enqueue(
            encodeDataStreamEvent({ type: "reasoning-end", id: "reasoning-1" }),
          );
          controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "assistant-1" }));
          controller.enqueue(encodeDataStreamEvent({ type: "step-start" }));
          controller.enqueue(encodeDataStreamEvent({
            type: "tool-input-start",
            toolCallId,
            toolName,
          }));
          controller.enqueue(encodeDataStreamEvent({
            type: "tool-input-delta",
            toolCallId,
            inputTextDelta: '{"target":"hero"}',
          }));
          controller.enqueue(encodeDataStreamEvent({
            type: "tool-input-available",
            toolCallId,
            toolName,
            input: { target: "hero" },
          }));

          const output = await tool.execute(
            { target: "hero" },
            { toolCallId },
          );
          controller.enqueue(encodeDataStreamEvent({
            type: "tool-output-available",
            toolCallId,
            output,
          }));
          controller.enqueue(
            encodeDataStreamEvent({ type: "text-delta", id: "assistant-1", delta: "Done." }),
          );
          controller.enqueue(encodeDataStreamEvent({ type: "step-end" }));
          controller.close();
          callbacks?.onFinish?.({
            text: "Done.",
            messages: [
              {
                id: "assistant-1",
                role: "assistant",
                parts: [{ type: "text", text: "Done." }],
              },
            ],
            toolCalls: [{
              id: toolCallId,
              name: toolName,
              args: { target: "hero" },
              status: "completed",
              result,
            }],
            status: "completed",
            usage: {
              promptTokens: 10,
              completionTokens: 5,
              totalTokens: 15,
            },
            metadata: {
              finishReason: "stop",
            },
          });
        },
      });

      return stream;
    },
  });
}

export async function readResponseText(response: Response): Promise<string> {
  return await response.text();
}

export async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  matcher: (text: string) => boolean,
): Promise<string> {
  const decoder = new TextDecoder();
  let output = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      return output;
    }

    output += decoder.decode(value, { stream: true });
    if (matcher(output)) {
      return output;
    }
  }
}

export async function readRemainingText(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  const decoder = new TextDecoder();
  let output = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      return output;
    }

    output += decoder.decode(value, { stream: true });
  }
}
