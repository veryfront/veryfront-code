import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  ARRAY_WRITE_ROUTES,
  installArrayWriteProbe,
  installCredentialProbes,
} from "#veryfront/security/http/credential-probes.test-helpers.ts";
import {
  isCheckedNativeRequestProperty,
  recordNativePrototypeUse,
  replaceRequestSignalGetter,
  withGlobalRequest,
} from "./native-request-use.test-helpers.ts";
import {
  assertArrayWritesUnobserved,
  assertNativeRequestProcessing,
  copyNativeHeaders,
  createNativeRequest,
  createNativeRequestInit,
  NATIVE_REQUEST_INIT_FIELDS,
  nativeFetchArguments,
  readOwnInitField,
  readSeparateSetCookies,
  toNativeHeaderRecord,
} from "./native-request-init.ts";

const BEARER = "Bearer vf-outbound-secret-5c8e";

// Probe tests pin what Deno 2.7.7's own Request and fetch call through the
// live prototypes; Node's undici and Bun take different internal paths.
const DENO_INTERNALS = { ignore: !isDeno };

describe("platform/compat/http/native-request-init", () => {
  for (const route of ARRAY_WRITE_ROUTES) {
    it(`refuses a credential-bearing call while ${route} observes array writes`, () => {
      assertNativeRequestProcessing();
      const probe = installArrayWriteProbe(route);
      let exposed: boolean;
      try {
        assertThrows(() => assertArrayWritesUnobserved(), TypeError, "Refused");
        assertThrows(() => assertNativeRequestProcessing(), TypeError, "Refused");
        // The helpers check at the fill and the read themselves.
        assertThrows(() => copyNativeHeaders({ authorization: BEARER }), TypeError, "Refused");
        assertThrows(() => toNativeHeaderRecord(new Headers()), TypeError, "Refused");
        // What the refusal prevents: the runtime's own header handling,
        // through captured methods alone, hands the bearer to the probe.
        const headers = new Headers();
        Reflect.apply(Headers.prototype.append, headers, ["authorization", BEARER]);
        Reflect.apply(Headers.prototype.get, headers, ["authorization"]);
        Reflect.apply(Headers.prototype.delete, headers, ["authorization"]);
        exposed = probe.saw(BEARER);
      } finally {
        probe.restore();
      }
      // Pinned to Deno 2.7.7's header list; Node's undici and Bun store it differently.
      if (isDeno) assertEquals(exposed, true);
      assertNativeRequestProcessing();
    });
  }

  it(
    "builds the headers and init without a patched intrinsic seeing the bearer",
    DENO_INTERNALS,
    () => {
      const fromHeaders = new Headers({ authorization: BEARER, accept: "application/json" });
      const fromRecord = { authorization: BEARER, accept: "application/json" };
      const fromPairs: [string, string][] = [["authorization", BEARER], ["accept", "text/plain"]];
      const signal = new AbortController().signal;
      const probes = installCredentialProbes();
      const requests: Request[] = [];
      try {
        for (const source of [fromHeaders, fromRecord, fromPairs]) {
          const headers = copyNativeHeaders(source);
          const init = createNativeRequestInit(undefined, { method: "GET", headers, signal });
          requests.push(new Request("https://api.example.test/v1/models", init));
        }
        // An ordinary init from a caller is rebuilt before the native call.
        requests.push(
          new Request(
            "https://api.example.test/v1/models",
            createNativeRequestInit({ headers: fromRecord, redirect: "manual" }),
          ),
        );
      } finally {
        probes.restore();
      }

      assertEquals(probes.saw(BEARER), false);
      assertEquals(requests.map((request) => request.headers.get("authorization")), [
        BEARER,
        BEARER,
        BEARER,
        BEARER,
      ]);
    },
  );

  it(
    "refuses a credential-bearing native call once its prototypes were replaced",
    DENO_INTERNALS,
    () => {
      assertNativeRequestProcessing();
      const probes = installCredentialProbes();
      try {
        // The probes replace Headers.prototype.has and append, which the native
        // Request constructor and fetch call with the headers as `this`.
        assertThrows(
          () => assertNativeRequestProcessing(),
          TypeError,
          "Headers.prototype.has was replaced",
        );
      } finally {
        probes.restore();
      }
      assertNativeRequestProcessing();

      const restoreSignal = replaceRequestSignalGetter();
      try {
        assertThrows(
          () => assertNativeRequestProcessing(),
          TypeError,
          "Request.prototype.signal was replaced",
        );
      } finally {
        restoreSignal();
      }
      assertNativeRequestProcessing();
    },
  );

  it(
    "checks everything the native Request constructor calls with the headers in reach",
    DENO_INTERNALS,
    () => {
      const used = recordNativePrototypeUse(() => {
        new Request(
          "https://api.example.test/v1/messages",
          createNativeRequestInit(undefined, {
            method: "POST",
            headers: copyNativeHeaders({ authorization: BEARER }),
            body: '{"model":"m"}',
          }),
        );
        const base = new Request("https://api.example.test/v1/messages", {
          method: "POST",
          body: "{}",
        });
        new Request(
          base,
          createNativeRequestInit(undefined, {
            headers: copyNativeHeaders({ authorization: BEARER }),
            body: '{"model":"m"}',
          }),
        );
      });

      assertEquals(used.filter((name) => !isCheckedNativeRequestProperty(name)), []);
    },
  );

  it("is what stops the probes: the ordinary forms expose the bearer", DENO_INTERNALS, () => {
    const headers = new Headers({ authorization: BEARER });
    const probes = installCredentialProbes();
    try {
      new Request("https://api.example.test/", { headers });
    } finally {
      probes.restore();
    }

    assertEquals(probes.saw(BEARER), true);
    assertEquals((probes.calls["Object.prototype.method"] ?? 0) > 0, true);
    assertEquals((probes.calls["next"] ?? 0) > 0, true);
  });

  it("gives the init every native field as its own property", () => {
    const headers = new Headers({ authorization: BEARER });
    const init = createNativeRequestInit({ method: "PUT", keepalive: true }, { headers });

    assertEquals(Object.getPrototypeOf(init), null);
    for (const field of NATIVE_REQUEST_INIT_FIELDS) {
      assertEquals(Object.hasOwn(init, field), true, field);
    }
    assertEquals(init.method, "PUT");
    assertEquals(init.keepalive, true);
    assertEquals(init.body, undefined);
    assertEquals(Object.getPrototypeOf(init.headers), null);
    assertEquals({ ...init.headers as Record<string, string> }, { authorization: BEARER });
    // A spread keeps every field its own, so it inherits nothing either.
    assertEquals(Object.hasOwn({ ...init }, "signal"), true);
  });

  it("keeps the request semantics a plain init gives", async () => {
    const controller = new AbortController();
    const request = new Request(
      "https://api.example.test/v1/messages",
      createNativeRequestInit(undefined, {
        method: "POST",
        headers: copyNativeHeaders({ "content-type": "application/json", "x-a": "1" }),
        body: '{"model":"m"}',
        redirect: "error",
        signal: controller.signal,
      }),
    );

    assertEquals(request.method, "POST");
    assertEquals(request.redirect, "error");
    assertEquals([...request.headers], [["content-type", "application/json"], ["x-a", "1"]]);
    assertEquals(await request.text(), '{"model":"m"}');
    assertEquals(request.signal.aborted, false);
    controller.abort();
    assertEquals(request.signal.aborted, true);
  });

  it("keeps a caller's non-enumerable init fields", async () => {
    const base = {} as RequestInit;
    Object.defineProperty(base, "method", { value: "POST", enumerable: false });
    Object.defineProperty(base, "body", { value: "{}", enumerable: false });
    Object.defineProperty(base, "headers", { value: { "x-a": "1" }, enumerable: false });

    const request = new Request("https://api.example.test/", createNativeRequestInit(base));

    assertEquals(request.method, "POST");
    assertEquals(await request.text(), "{}");
    assertEquals(request.headers.get("x-a"), "1");
  });

  it("reads each own init accessor once", () => {
    let reads = 0;
    const base = {} as RequestInit;
    Object.defineProperty(base, "method", {
      enumerable: true,
      get: () => (reads++ === 0 ? "POST" : "GET"),
    });

    const init = createNativeRequestInit(base);

    assertEquals(reads, 1);
    assertEquals(init.method, "POST");
  });

  it("keeps each set-cookie field separate through records, requests and fetch arguments", () => {
    const expiring = "a=1; Expires=Wed, 01 Oct 2026 07:28:00 GMT";
    const headers = new Headers({ authorization: BEARER });
    headers.append("set-cookie", expiring);
    headers.append("set-cookie", "b=2; Path=/");

    const record = toNativeHeaderRecord(headers);
    assertEquals(record["set-cookie"], undefined);
    assertEquals(readSeparateSetCookies(record), [expiring, "b=2; Path=/"]);
    assertEquals(copyNativeHeaders(record).getSetCookie(), [expiring, "b=2; Path=/"]);

    const init = createNativeRequestInit(undefined, { headers });
    const request = createNativeRequest("https://api.example.test/", init);
    assertEquals(request.headers.getSetCookie(), [expiring, "b=2; Path=/"]);
    assertEquals(request.headers.get("authorization"), BEARER);

    const fetchArguments = nativeFetchArguments("https://api.example.test/", init);
    const sent = new Request(fetchArguments[0], fetchArguments[1]);
    assertEquals(sent.headers.getSetCookie(), [expiring, "b=2; Path=/"]);
    assertEquals(sent.headers.get("authorization"), BEARER);
  });

  it("accepts an iterable of header pairs, as the native conversion does", () => {
    const pairs = new Map([["x-a", "1"], ["x-b", "2"]]);

    assertEquals(toNativeHeaderRecord(copyNativeHeaders(pairs as unknown as HeadersInit)), {
      "x-a": "1",
      "x-b": "2",
    });
    const init = createNativeRequestInit({ headers: pairs as unknown as HeadersInit });
    assertEquals({ ...init.headers as Record<string, string> }, { "x-a": "1", "x-b": "2" });
  });

  it("normalises each header value before joining repeats, as Headers does", () => {
    const init = createNativeRequestInit(undefined, {
      headers: [["x-test", "a\r\n"], ["x-test", " b "]],
    });

    assertEquals((init.headers as Record<string, string>)["x-test"], "a, b");
    assertEquals(
      new Request("https://api.example.test/", init).headers.get("x-test"),
      new Request("https://api.example.test/", {
        headers: [["x-test", "a\r\n"], ["x-test", " b "]],
      }).headers.get("x-test"),
    );
  });

  it("treats a plain record with its own iterator as header pairs", () => {
    const pairs = {
      *[Symbol.iterator]() {
        yield ["authorization", BEARER];
        yield ["x-a", "1"];
      },
    };

    const init = createNativeRequestInit({ headers: pairs as unknown as HeadersInit });
    assertEquals({ ...init.headers as Record<string, string> }, {
      authorization: BEARER,
      "x-a": "1",
    });
    assertEquals(copyNativeHeaders(pairs as unknown as HeadersInit).get("authorization"), BEARER);
  });

  it("reads only own init fields", () => {
    const inherited = Object.create({ method: "DELETE" }) as RequestInit;
    inherited.headers = { accept: "*/*" };

    assertEquals(readOwnInitField(inherited, "method"), undefined);
    assertEquals(readOwnInitField(inherited, "headers"), { accept: "*/*" });
    assertEquals(readOwnInitField(undefined, "body"), undefined);
  });

  it("copies repeated names as the wire joins them and rejects malformed pairs", () => {
    const headers = copyNativeHeaders([["accept", "a"], ["accept", "b"]]);
    assertEquals(toNativeHeaderRecord(headers).accept, "a, b");
    assertThrows(
      () => copyNativeHeaders([["accept"]] as unknown as HeadersInit),
      TypeError,
    );
  });

  it("loads when the global Request subclasses the native one", async () => {
    // A subclass owns no `headers` accessor: the native one sits further up
    // its prototype chain, as a Request wrapper installed during SSR leaves it.
    class SubclassedRequest extends Request {}
    assertEquals(
      Object.getOwnPropertyDescriptor(SubclassedRequest.prototype, "headers"),
      undefined,
    );

    const isolated = await withGlobalRequest(
      SubclassedRequest,
      () => import("./native-request-init.ts?request-subclass-without-own-headers"),
    );

    const expiring = "a=1; Expires=Wed, 01 Oct 2026 07:28:00 GMT";
    const headers = new Headers({ authorization: BEARER });
    headers.append("set-cookie", expiring);
    const request = isolated.createNativeRequest(
      "https://api.example.test/",
      isolated.createNativeRequestInit(undefined, { headers }),
    );

    assertEquals(request instanceof SubclassedRequest, true);
    assertEquals(request.headers.get("authorization"), BEARER);
    assertEquals(request.headers.getSetCookie(), [expiring]);
    // Both prototypes behind the subclass global are what the guard checks:
    // `signal` was snapshotted on the subclass prototype as absent, so an
    // exact copy of the native accessor shadowed there still refuses. The
    // shadow is the case this subclass path introduced, and unlike replacing
    // the native accessor it works on every runtime: Bun's Web IDL accessors
    // are non-configurable, so there `replaceRequestSignalGetter` throws
    // `Attempting to change the getter of an unconfigurable property` — which
    // is why the native replacement is only asserted in the Deno case above.
    isolated.assertNativeRequestProcessing();
    Object.defineProperty(SubclassedRequest.prototype, "signal", {
      ...Object.getOwnPropertyDescriptor(Request.prototype, "signal")!,
      configurable: true,
    });
    try {
      assertThrows(
        () => isolated.assertNativeRequestProcessing(),
        TypeError,
        "Request.prototype.signal was replaced",
      );
    } finally {
      Reflect.deleteProperty(SubclassedRequest.prototype, "signal");
    }
    isolated.assertNativeRequestProcessing();
  });

  it("catches an internal symbol shadowed on the subclass prototype", async () => {
    // `lockNativeRequestInternals` locks the native descriptors, which does
    // not stop a shadow one hop down. The subclass owns no internals at load,
    // so snapshotting only what each prototype already owns would leave every
    // snapshot unchanged when one is added, and the guard would still pass
    // while a replacement reached a credential-bearing request.
    class SubclassedRequest extends Request {}
    const internals = Reflect.ownKeys(Request.prototype).filter((key): key is symbol =>
      typeof key === "symbol" && key !== Symbol.iterator && key !== Symbol.toStringTag
    );
    // Deno keeps the request's header list behind these; another runtime may not.
    if (internals.length === 0) return;

    const isolated = await withGlobalRequest(
      SubclassedRequest,
      () => import("./native-request-init.ts?request-subclass-internal-shadow"),
    );
    isolated.assertNativeRequestProcessing();

    // The hostile case: an exact copy of the native descriptor, so nothing
    // about the member's shape changed — only which prototype answers for it.
    const shadowed = internals[0]!;
    Object.defineProperty(SubclassedRequest.prototype, shadowed, {
      ...Object.getOwnPropertyDescriptor(Request.prototype, shadowed)!,
      configurable: true,
    });
    try {
      assertThrows(() => isolated.assertNativeRequestProcessing(), TypeError, "Request.prototype");
    } finally {
      Reflect.deleteProperty(SubclassedRequest.prototype, shadowed);
    }
    isolated.assertNativeRequestProcessing();
  });

  it("catches a prototype inserted into the chain after load", async () => {
    // The member snapshots hold the objects that were in the chain at load.
    // `Object.setPrototypeOf` puts a new one between the subclass and the
    // native prototype, and a native internal defined there answers reads
    // without any snapshotted object's descriptor changing.
    class SubclassedRequest extends Request {}
    const isolated = await withGlobalRequest(
      SubclassedRequest,
      () => import("./native-request-init.ts?request-subclass-inserted-prototype"),
    );
    isolated.assertNativeRequestProcessing();

    const original = Object.getPrototypeOf(SubclassedRequest.prototype);
    const inserted = Object.create(original);
    Object.setPrototypeOf(SubclassedRequest.prototype, inserted);
    try {
      assertThrows(
        () => isolated.assertNativeRequestProcessing(),
        TypeError,
        "prototype chain of Request.prototype was changed",
      );
    } finally {
      Object.setPrototypeOf(SubclassedRequest.prototype, original);
    }
    isolated.assertNativeRequestProcessing();
  });

  it("refuses only the set-cookie path without a headers accessor", async () => {
    // A polyfill that exposes `headers` as an instance field leaves no getter
    // on any prototype to capture.
    class FieldHeadersRequest {
      readonly headers: Headers;
      constructor(_input: RequestInfo | URL, init?: RequestInit) {
        this.headers = new Headers(init?.headers);
      }
    }

    const isolated = await withGlobalRequest(
      FieldHeadersRequest,
      () => import("./native-request-init.ts?request-without-headers-accessor"),
    );

    // Every request without a set-cookie field still goes out.
    const plain = isolated.createNativeRequest(
      "https://api.example.test/",
      isolated.createNativeRequestInit(undefined, {
        headers: new Headers({ authorization: BEARER }),
      }),
    );
    assertEquals(plain.headers.get("authorization"), BEARER);

    const headers = new Headers({ authorization: BEARER });
    headers.append("set-cookie", "a=1; Path=/");
    const init = isolated.createNativeRequestInit(undefined, { headers });
    assertThrows(
      () => isolated.createNativeRequest("https://api.example.test/", init),
      TypeError,
      "no headers accessor on its prototype chain",
    );
    assertThrows(
      () => isolated.nativeFetchArguments("https://api.example.test/", init),
      TypeError,
      "no headers accessor on its prototype chain",
    );
  });
});
