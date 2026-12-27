import { describe, it } from "#veryfront/testing/bdd.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { createRunCredentialVault } from "./run-credential-vault.ts";

const binding = { allocationId: "allocation-a", invocationId: "invocation-a", generation: 1 };
const credentials = {
  signature: "test-signature",
  invocationToken: "test-invocation",
  eventToken: "test-event",
};
function setup() {
  let time = 100;
  const owner = new AbortController();
  const vault = createRunCredentialVault({
    binding: { ...binding },
    credentials: { ...credentials },
    expiresAtMs: 200,
    signal: owner.signal,
    now: () => time,
  });
  const context = { binding: { ...binding }, signal: new AbortController().signal, deadline: 180 };
  return { vault, owner, context, setTime: (value: number) => time = value };
}

describe("host run credential vault", () => {
  it("keeps credentials out of enumerable and serialized state", () => {
    const { vault, context } = setup();
    assertEquals(JSON.stringify(vault), "{}");
    assertEquals(
      vault.withCredentials(context, (value) => value.invocationToken),
      "test-invocation",
    );
    vault.close();
  });
  it("rejects every mismatched authenticated binding field", () => {
    const { vault, context } = setup();
    for (
      const changed of [{ allocationId: "other" }, { invocationId: "other" }, { generation: 2 }]
    ) {
      assertThrows(
        () =>
          vault.withCredentials({ ...context, binding: { ...binding, ...changed } }, () => {
            throw new Error("must not invoke callback");
          }),
        Error,
        "Run credentials unavailable",
      );
    }
    assertEquals(vault.withCredentials(context, (value) => value.eventToken), "test-event");
    vault.close();
  });
  it("snapshots caller-owned credentials and binding", () => {
    const source = { ...credentials };
    const expected = { ...binding };
    const vault = createRunCredentialVault({
      binding: expected,
      credentials: source,
      expiresAtMs: 200,
      signal: new AbortController().signal,
      now: () => 100,
    });
    source.invocationToken = "changed";
    expected.generation = 2;
    const { context } = setup();
    assertEquals(
      vault.withCredentials(context, (value) => value.invocationToken),
      "test-invocation",
    );
    vault.close();
  });
  it("revokes permanently at expiry, including if the clock moves back", () => {
    const { vault, context, setTime } = setup();
    setTime(200);
    assertThrows(
      () => vault.withCredentials(context, () => "leak"),
      Error,
      "Run credentials unavailable",
    );
    setTime(100);
    assertThrows(
      () => vault.withCredentials(context, () => "leak"),
      Error,
      "Run credentials unavailable",
    );
  });
  it("revokes on owner abort and explicit close", () => {
    for (const method of ["abort", "close"]) {
      const { vault, owner, context } = setup();
      if (method === "abort") owner.abort();
      else vault.close();
      vault.close();
      assertThrows(
        () => vault.withCredentials(context, () => "leak"),
        Error,
        "Run credentials unavailable",
      );
    }
  });
  it("rejects cancelled and expired calls without revoking the allocation", () => {
    const { vault, context } = setup();
    const cancelled = new AbortController();
    cancelled.abort();
    for (const changed of [{ signal: cancelled.signal }, { deadline: 100 }, { deadline: NaN }]) {
      assertThrows(
        () => vault.withCredentials({ ...context, ...changed }, () => "leak"),
        Error,
        "Run credentials unavailable",
      );
    }
    assertEquals(vault.withCredentials(context, (value) => Object.isFrozen(value)), true);
    vault.close();
  });
  it("fails closed on an invalid clock", () => {
    const { vault, context, setTime } = setup();
    setTime(NaN);
    assertThrows(
      () => vault.withCredentials(context, () => "leak"),
      Error,
      "Run credentials unavailable",
    );
    setTime(100);
    assertThrows(
      () => vault.withCredentials(context, () => "leak"),
      Error,
      "Run credentials unavailable",
    );
  });
  it("binds operation signals to close, owner cancellation and caller cancellation", () => {
    for (const method of ["close", "owner", "caller"]) {
      const { vault, owner, context } = setup();
      const caller = new AbortController();
      const signal = vault.signalFor({ ...context, signal: caller.signal });
      assertEquals(signal.aborted, false);
      if (method === "close") vault.close();
      else if (method === "owner") owner.abort();
      else caller.abort();
      assertEquals(signal.aborted, true);
      vault.close();
    }
  });
  it("refuses a lifetime signal for foreign bindings", () => {
    const { vault, context } = setup();
    assertThrows(() => vault.signalFor({ ...context, binding: { ...binding, generation: 2 } }));
    vault.close();
  });
  it("keeps sibling operations alive when a call expires between clock reads", () => {
    let time = 100;
    let advance = false;
    const vault = createRunCredentialVault({
      binding,
      credentials,
      expiresAtMs: 1000,
      signal: new AbortController().signal,
      now: () => advance ? time++ : time,
    });
    const context = { binding, signal: new AbortController().signal, deadline: 900 };
    try {
      const sibling = vault.signalFor(context);
      time = 199;
      advance = true;
      assertThrows(
        () => vault.signalFor({ ...context, deadline: 200 }),
        Error,
        "Run credentials unavailable",
      );
      assertEquals(sibling.aborted, false);
      assertEquals(vault.withCredentials(context, (value) => value.eventToken), "test-event");
    } finally {
      vault.close();
    }
  });
  it("revokes sibling operations when expiry or an invalid clock occurs between reads", () => {
    for (const secondRead of [1000, NaN]) {
      let time = 100;
      let advance = false;
      const vault = createRunCredentialVault({
        binding,
        credentials,
        expiresAtMs: 1000,
        signal: new AbortController().signal,
        now: () => {
          const current = time;
          if (advance) time = secondRead;
          return current;
        },
      });
      const context = { binding, signal: new AbortController().signal, deadline: 900 };
      try {
        const sibling = vault.signalFor(context);
        advance = true;
        assertThrows(() => vault.signalFor(context), Error, "Run credentials unavailable");
        assertEquals(sibling.aborted, true);
        time = 100;
        advance = false;
        assertThrows(
          () => vault.withCredentials(context, () => "leak"),
          Error,
          "Run credentials unavailable",
        );
      } finally {
        vault.close();
      }
    }
  });
  it("rejects invalid admission data without including credentials in errors", () => {
    const owner = new AbortController();
    const options = {
      binding,
      credentials,
      expiresAtMs: 200,
      signal: owner.signal,
      now: () => 100,
    };
    for (
      const changed of [{ expiresAtMs: NaN }, { expiresAtMs: 100 }, {
        binding: { ...binding, generation: 0 },
      }, { credentials: { ...credentials, invocationToken: "secret\ninvalid" } }]
    ) {
      assertThrows(
        () => createRunCredentialVault({ ...options, ...changed }),
        Error,
        "Invalid run credential admission",
      );
    }
    owner.abort();
    assertThrows(
      () => createRunCredentialVault(options),
      Error,
      "Invalid run credential admission",
    );
  });
});
