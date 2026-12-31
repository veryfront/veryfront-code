import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { BrokerIngressError } from "./broker-ingress.ts";
import { postRuntimeAdmission, runtimeAdmissionEndpoint } from "./runtime-admission-transport.ts";

const input = {
  url: runtimeAdmissionEndpoint("https://api.example.test", "run-1", "admission"),
  headers: {},
  body: "{}",
  signal: new AbortController().signal,
  validate: (value: unknown) => value,
};

describe("runtime admission transport", () => {
  it("refuses unsafe destinations before reading a workload credential", async () => {
    let reads = 0;
    for (
      const url of [
        "http://localhost/runs",
        input.url + "?extra",
        input.url + "#fragment",
        "https://user@api.example.test/",
      ]
    ) {
      await assertRejects(() =>
        postRuntimeAdmission({
          ...input,
          url,
          readBrokerCredential: () => {
            reads++;
            return Promise.resolve("a.b.c");
          },
          fetch: () => {
            throw new Error("unexpected transport");
          },
        }), TypeError);
    }
    assertEquals(reads, 0);
  });

  it("accepts exactly 16 KiB and refuses a longer response even if the prefix parses", async () => {
    const body = JSON.stringify("x".repeat(16 * 1024 - 2));
    const validated: unknown[] = [];
    const send = (text: string) =>
      postRuntimeAdmission({
        ...input,
        fetch: () => Promise.resolve(new Response(text)),
        validate: (value) => validated.push(value),
      });
    assertEquals(await send(body), 1);
    await assertRejects(() => send(body + " "), BrokerIngressError, "BROKER_UNAVAILABLE");
    assertEquals(validated.length, 1);
  });

  it("does not accept a receipt if the owner cancels during validation", async () => {
    const owner = new AbortController();
    let attempts = 0;
    const failure = await assertRejects(
      () =>
        postRuntimeAdmission({
          ...input,
          signal: owner.signal,
          fetch: () => {
            attempts++;
            return Promise.resolve(Response.json({ accepted: true }));
          },
          readBrokerCredential: () => Promise.resolve("a.b.c"),
          validate: (receipt) => {
            owner.abort(new Error("private diagnostic"));
            return receipt;
          },
        }),
      BrokerIngressError,
      "BROKER_UNAVAILABLE",
    );
    assertEquals(owner.signal.aborted, true);
    assertEquals(attempts, 1);
    assert(failure instanceof BrokerIngressError);
    assertEquals(failure.cause, undefined);
  });
});
