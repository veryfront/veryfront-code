import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ParsedHostedChatRequest } from "#veryfront/agent/hosted/chat-request-parser.ts";
import {
  createHostedDelegatedUserApiClient,
  registerHostedDelegatedUserCredential,
} from "#veryfront/agent/hosted/delegated-user-credential.ts";

const API_URL = "https://api.veryfront.example";
const TOKEN = "vf-delegated-user-token-j1k2l3";
const RENEWED_TOKEN = "vf-delegated-user-token-renewed-m4n5o6";
const RUN_ID = "run_root_1";

type Call = { url: string; headers: Headers };

function recordingFetch(
  respond: (call: Call) => Response,
): { calls: Call[]; fetch: typeof globalThis.fetch } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = { url: String(input), headers: new Headers(init?.headers) };
      calls.push(call);
      return Promise.resolve(respond(call));
    }) as typeof globalThis.fetch,
  };
}

function boundRequest(): ParsedHostedChatRequest {
  const request = { authToken: "test-execution-authority" } as ParsedHostedChatRequest;
  registerHostedDelegatedUserCredential(request, TOKEN, RUN_ID);
  return request;
}

describe("delegated user grant renewal intrinsics", () => {
  it("reads the renewed grant through intrinsics captured at load", async () => {
    const api = recordingFetch((call) =>
      call.url.endsWith("/renew")
        ? Response.json({ token: RENEWED_TOKEN })
        : Response.json({ ok: true })
    );
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    const decoder = new TextDecoder();
    const seen: string[] = [];
    const bodyDescriptor = Object.getOwnPropertyDescriptor(Response.prototype, "body")!;
    const getReader = ReadableStream.prototype.getReader;
    const read = ReadableStreamDefaultReader.prototype.read;
    Object.defineProperty(Response.prototype, "body", {
      ...bodyDescriptor,
      get(this: Response) {
        seen.push("Response.prototype.body");
        return Reflect.apply(bodyDescriptor.get!, this, []);
      },
    });
    ReadableStream.prototype.getReader = function (this: ReadableStream, ...args: unknown[]) {
      seen.push("getReader");
      return Reflect.apply(getReader, this, args);
    } as typeof getReader;
    ReadableStreamDefaultReader.prototype.read = async function (
      this: ReadableStreamDefaultReader,
    ) {
      const step = await Reflect.apply(read, this, []);
      if (step.value instanceof Uint8Array) seen.push(decoder.decode(step.value));
      return step;
    };
    let renewal: string;
    try {
      renewal = await client.renew();
    } finally {
      Object.defineProperty(Response.prototype, "body", bodyDescriptor);
      ReadableStream.prototype.getReader = getReader;
      ReadableStreamDefaultReader.prototype.read = read;
    }
    assertEquals(renewal, "renewed");
    assertEquals(seen, []);
    await client.request("/inbox");
    assertEquals(api.calls.at(-1)!.headers.get("authorization"), `Bearer ${RENEWED_TOKEN}`);
  });
});
