import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { prepareDuringRemoteMcpRequest, remoteMcpDispatchObserver } from "./remote-mcp-dispatch.ts";

Deno.test("catalog validation failures wait for the dispatched request to settle", async () => {
  const context = {};
  const response = Promise.withResolvers<void>();
  const validating = Promise.withResolvers<void>();
  const order: string[] = [];
  const result = prepareDuringRemoteMcpRequest(context, async () => {
    remoteMcpDispatchObserver(context)!();
    await response.promise;
    order.push("answered");
    throw new Error("profile unavailable");
  }, () => {
    order.push("validate");
    validating.resolve();
    throw new TypeError("invalid catalog");
  });
  const failure = assertRejects(() => result, TypeError, "invalid catalog").then(() => {
    order.push("rejected");
  });
  await validating.promise;
  assertEquals(remoteMcpDispatchObserver(context), undefined);
  response.resolve();
  await failure;
  assertEquals(order, ["validate", "answered", "rejected"]);
});

Deno.test("early transport failure releases catalog work without a dispatch signal", async () => {
  const context = {};
  let validations = 0;
  await assertRejects(
    () =>
      prepareDuringRemoteMcpRequest(context, async () => {
        throw new Error("transport unavailable");
      }, () => {
        validations++;
      }),
    Error,
    "transport unavailable",
  );
  assertEquals(validations, 1);
  assertEquals(remoteMcpDispatchObserver(context), undefined);
});
