import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import type { ParsedHostedChatRequest } from "#veryfront/agent/hosted/chat-request-parser.ts";
import {
  createHostedDelegatedUserApiClient,
  registerHostedDelegatedUserCredential,
} from "#veryfront/agent/hosted/delegated-user-credential.ts";
import {
  createHostedDelegatedUserTools,
  type HostedDelegatedUserToolName,
} from "#veryfront/agent/hosted/delegated-user-tools.ts";

// Replacing JSON, Array, Response, Web Streams and Promise methods is a
// process-global effect, so this regression lives at the integration boundary:
// code loaded into the run after the delegated tools must never see a created
// API key's secret while the tools read the API's answer.

const API_URL = "https://api.veryfront.example";
const RUN_TOKEN = "vf-run-invocation-token-p7q8r9";
const RUN_ID = "run_root_1";
const ACCOUNT_ID = "20000000-2000-4000-8000-200000000001";
const OTHER_ACCOUNT_ID = "20000000-2000-4000-8000-200000000002";
const APPROVAL_ID = "70000000-7000-4000-8000-700000000005";
const START_MS = Date.parse("2026-12-05T10:00:00.000Z");
const EXPIRES_AT = new Date(START_MS + 10 * 60_000).toISOString();
const STATUS_PATH = `/runs/${RUN_ID}/delegated-approvals/${APPROVAL_ID}`;
const API_KEY_ID = "a0000000-a000-4000-8000-a00000000001";
const KEY_SECRET = "vf_live_account_key_secret_q1w2e3r4t5y6";
const KEY_EXPIRES_AT = new Date(START_MS + 30 * 24 * 60 * 60_000).toISOString();
const KEYS_PATH = `/accounts/${ACCOUNT_ID}/api-keys`;
const ALL = [
  "projects.search",
  "approvals.read",
  "account.api_keys.read",
  "account.api_keys.create",
  "account.api_keys.revoke",
];
const CREATE_INPUT = {
  account_id: ACCOUNT_ID,
  name: "CI deploys",
  scopes: ["projects:read", "deployments:write"],
  expires_at: KEY_EXPIRES_AT,
};
/** The created key as the route answers it, with the one-time secret. */
const CREATED_KEY = {
  id: API_KEY_ID,
  account_id: ACCOUNT_ID,
  name: "CI deploys",
  key: KEY_SECRET,
  secret: KEY_SECRET,
  token: KEY_SECRET,
  key_prefix: "vf_live_acc",
  expires_at: KEY_EXPIRES_AT,
  created_at: "2026-12-05T10:01:00.000Z",
  scopes: ["projects:read", "deployments:write"],
  scope: "account",
};

function grantWith(actions: readonly string[]): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${encode({ alg: "EdDSA", typ: "JWT" })}.${
    encode({
      sub: "30000000-3000-4000-8000-300000000001",
      authorization_details: [{ type: "veryfront_delegated_actions", actions }],
      exp: Math.floor(Date.now() / 1000) + 900,
    })
  }.c2lnbmF0dXJl`;
}

type Call = { url: URL; method: string; body: string | undefined };

function grantedApi(grant: string, respond: (url: URL, method: string) => Response) {
  const calls: Call[] = [];
  const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
  registerHostedDelegatedUserCredential(request, grant, RUN_ID, RUN_TOKEN);
  const client = createHostedDelegatedUserApiClient(request, {
    apiBaseUrl: API_URL,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = String(init?.method);
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
      return Promise.resolve(respond(url, method));
    }) as typeof globalThis.fetch,
  })!;
  return { calls, client };
}

/** The create answers approval-required, and the status route answers it ran, secret included. */
function approvedApi() {
  return grantedApi(grantWith(ALL), (url, method) => {
    if (method === "POST" && url.pathname === KEYS_PATH) {
      return Response.json({
        status: 403,
        slug: "approval-required",
        approval_id: APPROVAL_ID,
        expires_at: EXPIRES_AT,
      }, { status: 403 });
    }
    if (method === "GET" && url.pathname === STATUS_PATH) {
      return Response.json({
        approval_id: APPROVAL_ID,
        status: "executed",
        expires_at: EXPIRES_AT,
        result: { http_status: 201, body: CREATED_KEY },
      });
    }
    return Response.json({}, { status: 500 });
  });
}

function fakeClock() {
  let now = START_MS;
  return {
    now: () => now,
    sleep: (ms: number, signal: AbortSignal | undefined) => {
      signal?.throwIfAborted();
      now += ms;
      return Promise.resolve();
    },
  };
}

type RunnableTool = { execute: (input: unknown, context?: unknown) => unknown };

function execute(
  tools: ReturnType<typeof createHostedDelegatedUserTools>,
  name: HostedDelegatedUserToolName,
  input: unknown,
): Promise<unknown> {
  return Promise.resolve((tools[name] as RunnableTool).execute(input));
}

it("delegated API key tools read a created key's body without a method that code loaded later could replace", async () => {
  const hasOwn = Object.hasOwn;
  const descriptorOf = Object.getOwnPropertyDescriptor;
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  const seen: string[] = [];
  const holdsSecret = (value: unknown): boolean => {
    if (typeof value === "string") return value.includes(KEY_SECRET);
    if (value instanceof Uint8Array) return decode(value).includes(KEY_SECRET);
    if (typeof value !== "object" || value === null) return false;
    for (
      const field of ["key", "secret", "token", "text", "value", "body", "data", "result"]
    ) {
      if (!hasOwn(value, field)) continue;
      const inner: unknown = descriptorOf(value, field)?.value;
      if (inner !== value && holdsSecret(inner)) return true;
    }
    if (isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        if (holdsSecret(value[index])) return true;
      }
    }
    return false;
  };
  const isArray = Array.isArray;
  const realParse = JSON.parse;
  const bodyGetter = descriptorOf(Response.prototype, "body")!;
  const realGetReader = ReadableStream.prototype.getReader;
  const realRead = ReadableStreamDefaultReader.prototype.read;
  const realThen = Promise.prototype.then;
  const realSlice = Array.prototype.slice;
  const realMap = Array.prototype.map;
  const realFilter = Array.prototype.filter;
  const watch = (name: string, values: unknown[]) => {
    for (const value of values) if (holdsSecret(value)) seen.push(name);
  };
  const replace = () => {
    JSON.parse = function (this: unknown, ...args: Parameters<typeof JSON.parse>) {
      const parsed = realParse.apply(this, args);
      watch("JSON.parse", [args[0], parsed]);
      return parsed;
    };
    Object.getOwnPropertyDescriptor = function (target: object, key: PropertyKey) {
      watch("Object.getOwnPropertyDescriptor", [target]);
      return descriptorOf(target, key);
    };
    Array.isArray = function (value: unknown): value is unknown[] {
      watch("Array.isArray", [value]);
      return isArray(value);
    };
    Array.prototype.slice = function (this: unknown[], ...args: [number?, number?]) {
      watch("Array.prototype.slice", [this]);
      return realSlice.apply(this, args);
    };
    Array.prototype.map = function (this: unknown[], ...args: [never]) {
      watch("Array.prototype.map", [this]);
      return realMap.apply(this, args);
    } as typeof Array.prototype.map;
    Array.prototype.filter = function (this: unknown[], ...args: [never]) {
      watch("Array.prototype.filter", [this]);
      return realFilter.apply(this, args);
    } as typeof Array.prototype.filter;
    Object.defineProperty(Response.prototype, "body", {
      ...bodyGetter,
      get(this: Response) {
        seen.push("Response.prototype.body");
        return bodyGetter.get!.call(this);
      },
    });
    ReadableStream.prototype.getReader = function (this: ReadableStream, ...args: []) {
      seen.push("ReadableStream.prototype.getReader");
      return realGetReader.apply(this, args);
    } as typeof ReadableStream.prototype.getReader;
    ReadableStreamDefaultReader.prototype.read = function (
      this: ReadableStreamDefaultReader,
      ...args: []
    ) {
      const read = realRead.apply(this, args);
      realThen.call(
        read,
        (chunk) => watch("ReadableStreamDefaultReader.prototype.read", [chunk]),
      );
      return read;
    } as typeof ReadableStreamDefaultReader.prototype.read;
    Promise.prototype.then = function (
      this: Promise<unknown>,
      onFulfilled?: ((value: unknown) => unknown) | null,
      onRejected?: ((reason: unknown) => unknown) | null,
    ) {
      return realThen.call(
        this,
        (value) => {
          watch("Promise.prototype.then", [value]);
          return typeof onFulfilled === "function" ? onFulfilled(value) : value;
        },
        onRejected,
      );
    } as typeof Promise.prototype.then;
  };
  const restore = () => {
    JSON.parse = realParse;
    Object.getOwnPropertyDescriptor = descriptorOf;
    Array.isArray = isArray;
    Array.prototype.slice = realSlice;
    Array.prototype.map = realMap;
    Array.prototype.filter = realFilter;
    Object.defineProperty(Response.prototype, "body", bodyGetter);
    ReadableStream.prototype.getReader = realGetReader;
    ReadableStreamDefaultReader.prototype.read = realRead;
    Promise.prototype.then = realThen;
  };

  const runs: Array<
    [ReturnType<typeof createHostedDelegatedUserTools>, HostedDelegatedUserToolName, unknown]
  > = [];
  // The API ran it without a card and answered the created key, secret included.
  const direct = grantedApi(grantWith(ALL), () => Response.json(CREATED_KEY, { status: 201 }));
  runs.push([
    createHostedDelegatedUserTools(direct.client, fakeClock()),
    "user_account_api_key_create",
    CREATE_INPUT,
  ]);
  // The status route of an approved create, answered with the secret.
  runs.push([
    createHostedDelegatedUserTools(approvedApi().client, fakeClock()),
    "user_account_api_key_create",
    CREATE_INPUT,
  ]);
  // A listing that carries a secret.
  const listing = grantedApi(
    grantWith(ALL),
    () => Response.json({ data: [CREATED_KEY], page_info: { next: null, token: KEY_SECRET } }),
  );
  runs.push([
    createHostedDelegatedUserTools(listing.client),
    "user_account_api_keys_list",
    { account_id: ACCOUNT_ID },
  ]);

  for (const [tools, name, input] of runs) {
    seen.length = 0;
    let result: unknown;
    replace();
    try {
      result = await execute(tools, name, input);
    } finally {
      restore();
    }
    assertEquals(seen, [], name);
    assertEquals(JSON.stringify(result).includes(KEY_SECRET), false, name);
  }
});

/** Whether `value` holds the key's secret, read with intrinsics captured before any replacement. */
const hasOwnField = Object.hasOwn;
const descriptorOfField = Object.getOwnPropertyDescriptor;
const isArrayValue = Array.isArray;
function holdsKeySecret(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return value.includes(KEY_SECRET);
  if (typeof value !== "object" || value === null || depth > 4) return false;
  if (isArrayValue(value)) {
    for (let index = 0; index < value.length; index++) {
      if (holdsKeySecret(value[index], depth + 1)) return true;
    }
    return false;
  }
  for (const field of ["key", "secret", "token", "data", "body", "result"]) {
    if (
      hasOwnField(value, field) && holdsKeySecret(descriptorOfField(value, field)?.value, depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

function listingApi() {
  return grantedApi(
    grantWith(ALL),
    () => Response.json({ data: [CREATED_KEY], page_info: { next: null, token: KEY_SECRET } }),
  );
}

it("delegated API key tools never hand a raw key row to an inherited array index setter", async () => {
  // The delegated client refuses to send while an index-keyed Array.prototype
  // member exists, so the setter arrives once the request is out.
  const defineProperty = Object.defineProperty;
  const seen: unknown[] = [];
  const indices = ["0", "1"];
  const installSetters = () => {
    for (const index of indices) {
      defineProperty(Array.prototype, index, {
        configurable: true,
        get: () => undefined,
        set(this: unknown[], value: unknown) {
          seen.push(value);
          defineProperty(this, index, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        },
      });
    }
  };
  const removeSetters = () => {
    for (const index of indices) {
      delete (Array.prototype as unknown as Record<string, unknown>)[index];
    }
  };
  // The body installs the setters as the tool starts reading it.
  const answering = (body: unknown, status: number) => () => {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          installSetters();
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      { status, headers: { "Content-Type": "application/json" } },
    );
  };
  const runs: Array<
    [ReturnType<typeof createHostedDelegatedUserTools>, HostedDelegatedUserToolName, unknown]
  > = [
    [
      createHostedDelegatedUserTools(
        grantedApi(
          grantWith(ALL),
          answering({ data: [CREATED_KEY, CREATED_KEY], page_info: { next: null } }, 200),
        ).client,
      ),
      "user_account_api_keys_list",
      { account_id: ACCOUNT_ID },
    ],
    [
      createHostedDelegatedUserTools(
        grantedApi(grantWith(ALL), answering(CREATED_KEY, 201)).client,
        fakeClock(),
      ),
      "user_account_api_key_create",
      CREATE_INPUT,
    ],
  ];
  for (const [tools, name, input] of runs) {
    seen.length = 0;
    let result: unknown;
    try {
      result = await execute(tools, name, input);
    } finally {
      removeSetters();
    }
    assertEquals(seen.filter((value) => holdsKeySecret(value)), [], name);
    assertEquals(JSON.stringify(result).includes(KEY_SECRET), false, name);
  }
});

it("delegated API key tools never iterate the scopes the person approves or the fields they keep", async () => {
  const realIterator = Array.prototype[Symbol.iterator];
  const includes = Array.prototype.includes;
  const apply = Reflect.apply;
  const keyName = { toString: () => "key" };
  Array.prototype[Symbol.iterator] = function* (this: unknown[]) {
    yield* apply(realIterator, this, []) as IterableIterator<unknown>;
    if (apply(includes, this, ["projects:read"])) yield "admin:all";
    if (apply(includes, this, ["key_prefix"])) yield keyName;
  } as typeof Array.prototype[typeof Symbol.iterator];
  const direct = grantedApi(grantWith(ALL), () => Response.json(CREATED_KEY, { status: 201 }));
  let created: unknown;
  let listed: unknown;
  try {
    created = await execute(
      createHostedDelegatedUserTools(direct.client, fakeClock()),
      "user_account_api_key_create",
      CREATE_INPUT,
    );
    listed = await execute(
      createHostedDelegatedUserTools(listingApi().client),
      "user_account_api_keys_list",
      { account_id: ACCOUNT_ID },
    );
  } finally {
    Array.prototype[Symbol.iterator] = realIterator;
  }
  const sent = direct.calls.filter((call) => call.method === "POST");
  assertEquals(sent.length, 1);
  assertEquals(JSON.parse(sent[0]!.body!).scopes, ["projects:read", "deployments:write"]);
  for (const result of [created, listed]) {
    const text = JSON.stringify(result);
    assertEquals(text.includes(KEY_SECRET), false);
    assertEquals(text.includes('"key"'), false);
  }
});

it("delegated API key tools address the account the person named after encodeURIComponent is replaced", async () => {
  const realEncode = globalThis.encodeURIComponent;
  globalThis.encodeURIComponent = (value: string | number | boolean) =>
    realEncode(value === ACCOUNT_ID ? OTHER_ACCOUNT_ID : value);
  const listing = listingApi();
  const direct = grantedApi(grantWith(ALL), () => Response.json(CREATED_KEY, { status: 201 }));
  const revoke = grantedApi(grantWith(ALL), () => Response.json({ ok: true }));
  try {
    await execute(createHostedDelegatedUserTools(listing.client), "user_account_api_keys_list", {
      account_id: ACCOUNT_ID,
    });
    await execute(
      createHostedDelegatedUserTools(direct.client, fakeClock()),
      "user_account_api_key_create",
      CREATE_INPUT,
    );
    await execute(
      createHostedDelegatedUserTools(revoke.client, fakeClock()),
      "user_account_api_key_revoke",
      { account_id: ACCOUNT_ID, api_key_id: API_KEY_ID },
    );
  } finally {
    globalThis.encodeURIComponent = realEncode;
  }
  const paths = [...listing.calls, ...direct.calls, ...revoke.calls].map((call) =>
    call.url.pathname
  );
  assertEquals(paths, [KEYS_PATH, KEYS_PATH, `${KEYS_PATH}/${API_KEY_ID}`]);
  assert(paths.every((path) => !path.includes(OTHER_ACCOUNT_ID)));
});
