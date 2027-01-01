import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { API_ROUTE_ERROR } from "#veryfront/errors";
import { ExecutorAgentError } from "#veryfront/agent/hosted/executor-agent-schema.ts";
import { ERROR_DIAGNOSTIC_MAX_LENGTH_CHARS } from "#veryfront/errors/safe-diagnostics.ts";
import { sanitizeWorkerDataModuleStack, serializeError } from "./worker-error-serialization.ts";

describe("worker-script serializeError", () => {
  it("serializes fixed authentication diagnostics across the worker boundary", () => {
    const serialized = serializeError(new ExecutorAgentError("agent-provider-auth-error"));
    assertEquals(serialized.message, "Agent provider authentication failed");
    assertEquals(serialized.problem?.title, "Agent provider authentication failed");
    assertEquals(serialized.problem?.slug, "agent-provider-auth-error");
    assertEquals(serialized.problem?.status, 401);
  });

  it("serializes a standard Error preserving message, name, and stack", () => {
    const err = new Error("boom");
    const serialized = serializeError(err);

    assertEquals(serialized.message, "boom");
    assertEquals(serialized.name, "Error");
    assertExists(serialized.stack);
    assertEquals(Object.hasOwn(serialized, "type"), false);
    assertEquals(Object.hasOwn(serialized, "status"), false);
    assertEquals(Object.hasOwn(serialized, "detail"), false);
  });

  it("preserves the subclass name for custom Error types", () => {
    class TypeErrorish extends Error {
      override name = "TypeErrorish";
    }
    const serialized = serializeError(new TypeErrorish("bad type"));
    assertEquals(serialized.name, "TypeErrorish");
    assertEquals(serialized.message, "bad type");
  });

  it("does not trust RFC 9457 fields attached to a plain project error", () => {
    const err = Object.assign(new Error("not found"), {
      type: "https://veryfront.com/errors/not-found",
      status: 404,
      detail: "Resource was not located",
    });
    const serialized = serializeError(err);

    assertEquals(serialized.message, "not found");
    assertEquals(serialized.problem?.slug, "unknown-error");
    assertEquals(serialized.problem?.status, 500);
    assertEquals(serialized.problem?.detail, "not found");
  });

  it("preserves a detached registered problem snapshot", () => {
    const serialized = serializeError(API_ROUTE_ERROR.create({
      message: "route failed",
      detail: "private route detail",
    }));

    assertEquals(serialized.message, "route failed");
    assertEquals(serialized.problem, {
      slug: "api-route-error",
      category: "ROUTE",
      status: 500,
      title: "API route definition error",
      suggestion: "Review API route configuration",
      detail: "private route detail",
      cause: undefined,
      instance: undefined,
    });
    assertExists(serialized.stack);
  });

  it("fails closed without invoking traps on an Error proxy", () => {
    let trapCalls = 0;
    const hostile = new Proxy(new Error("must not escape"), {
      get() {
        trapCalls++;
        throw new Error("hostile getter");
      },
      getOwnPropertyDescriptor(target, property) {
        trapCalls++;
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
      getPrototypeOf(target) {
        trapCalls++;
        return Reflect.getPrototypeOf(target);
      },
      ownKeys(target) {
        trapCalls++;
        return Reflect.ownKeys(target);
      },
    });

    const serialized = serializeError(hostile);

    assertEquals(trapCalls, 0);
    assertEquals(serialized.message, "Unknown error");
    assertEquals(serialized.problem?.slug, "unknown-error");
    assertEquals(serialized.problem?.status, 500);
    assertEquals(serialized.problem?.detail, "Unknown error");
  });

  it("serializes a non-Error value via String() with name 'Error'", () => {
    const serialized = serializeError("just a string");
    assertEquals(serialized.message, "just a string");
    assertEquals(serialized.name, "Error");
    assertEquals(serialized.stack, undefined);

    const numSerialized = serializeError(42);
    assertEquals(numSerialized.message, "42");
    assertEquals(numSerialized.name, "Error");

    const nullSerialized = serializeError(null);
    assertEquals(nullSerialized.message, "null");
  });

  it("does not invoke project conversion hooks on thrown objects", () => {
    let conversionCount = 0;
    const hostile = {
      [Symbol.toPrimitive]() {
        conversionCount++;
        throw new Error("project conversion hook ran");
      },
      toString() {
        conversionCount++;
        throw new Error("project toString hook ran");
      },
    };

    const serialized = serializeError(hostile);

    assertEquals(conversionCount, 0);
    assertEquals(serialized.message, "Unknown error");
    assertEquals(serialized.problem?.slug, "unknown-error");
  });

  it("serializes the top-level Error even when it has a nested cause", () => {
    const root = new Error("root cause");
    const wrapper = new Error("wrapper failure", { cause: root });
    const serialized = serializeError(wrapper);

    // Only the top-level error is serialized into the transport shape.
    assertEquals(serialized.message, "wrapper failure");
    assertEquals(serialized.name, "Error");
    // The serialized shape does not carry a `cause` field.
    assertEquals((serialized as unknown as Record<string, unknown>).cause, undefined);
  });

  it("bounds worker-owned diagnostic fields before transport", () => {
    const oversized = "x".repeat(ERROR_DIAGNOSTIC_MAX_LENGTH_CHARS * 4);
    const error = new Error(oversized);
    error.name = oversized;

    const serialized = serializeError(error);

    assert(serialized.message.length <= ERROR_DIAGNOSTIC_MAX_LENGTH_CHARS);
    assert(serialized.name.length <= ERROR_DIAGNOSTIC_MAX_LENGTH_CHARS);
    assert(
      (serialized.problem?.detail?.length ?? 0) <= ERROR_DIAGNOSTIC_MAX_LENGTH_CHARS,
    );
  });

  it("redacts a complete percent-encoded data URL containing raw parentheses", () => {
    const digest = "a".repeat(64);
    const sentinel = "VF_SECRET_AFTER_PAREN";
    const stack =
      `SyntaxError: data:text/javascript;charset=utf-8,var%20f%3D(x)%3D%3Ex%3B%0Aconst%20${sentinel}%20%3D%20%3B#sha256=${digest}:2:31`;

    const sanitized = sanitizeWorkerDataModuleStack(stack, digest);

    assert(!sanitized.includes("data:text/javascript"));
    assert(!sanitized.includes(sentinel));
    assertEquals(sanitized, `SyntaxError: vf-api:${digest}:2:31`);
  });
});
