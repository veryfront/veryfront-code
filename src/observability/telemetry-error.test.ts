import "#veryfront/schemas/_test-setup.ts";
import { API_CLIENT_ERROR } from "#veryfront/errors";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  LOG_PREVIEW_MAX_LENGTH_CHARS,
  MAX_STRING_DISPLAY_LENGTH,
  MAX_TRACE_ATTRIBUTE_VALUE_SIZE,
} from "#veryfront/utils/constants/index.ts";
import {
  MAX_STRUCTURED_TELEMETRY_CONTAINER_ENTRIES,
  MAX_TELEMETRY_ATTRIBUTE_COUNT,
  MAX_TELEMETRY_ATTRIBUTE_KEY_LENGTH,
} from "./limits.ts";
import {
  sanitizeErrorForTelemetry,
  sanitizeStructuredTelemetryData,
  sanitizeTelemetryAttributes,
  sanitizeTelemetryAttributeValue,
  summarizeErrorCausesForLog,
  type TelemetryAttributeValue,
  telemetryErrorCauseType,
  telemetryErrorType,
} from "./telemetry-error.ts";
import {
  createRuntimeProviderStreamFailure,
  readRuntimeProviderStreamFailureCause,
  readStreamFailureDiagnosticCause,
  recordStreamFailureDiagnosticCause,
} from "#veryfront/runtime/provider-stream-error-provenance.ts";
import { createClassifiedProviderStreamProtocolError } from "#veryfront/provider/runtime-loader/stream-protocol-classification-factories.ts";
import { isNativeErrorWithoutHooks } from "#veryfront/platform/compat/error-introspection.ts";
import {
  buildProviderError,
  ProviderRateLimitError,
  ProviderRequestError,
  ProviderStreamProtocolError,
} from "#veryfront/provider/runtime-loader/provider-http.ts";
import { withRuntimeProviderStreamErrorProvenance } from "#veryfront/agent/runtime/chat-stream-handler.ts";
import type { ModelRuntime } from "#veryfront/provider/types.ts";

describe("observability/telemetry-error", () => {
  it("ignores forged provider deadline fields without invoking accessors", () => {
    const forged = new ProviderRequestError({
      provider: "anthropic",
      status: 0,
      retryable: true,
      message: "private model and prompt",
    });
    Object.defineProperty(forged, "providerDeadline", {
      get() {
        throw new Error("must not run");
      },
    });
    const clone = Object.assign(new Error("private upstream failure"), {
      providerDeadline: "stream-chunk",
    });
    for (const cause of [forged, clone]) {
      const summary = summarizeErrorCausesForLog(new Error("failed", { cause }));
      assertEquals(summary?.[0]?.providerDeadline, undefined);
      assertEquals(summary?.[0]?.messageRedacted, true);
    }
  });

  it("sanitizes hostile flattened attributes without throwing", () => {
    const attributes: Record<string, string> = { safe: "value" };
    Object.defineProperty(attributes, "detail", {
      enumerable: true,
      get() {
        throw new Error("hostile attribute getter");
      },
    });
    Object.defineProperty(attributes, "apiKey", {
      enumerable: true,
      get() {
        throw new Error("secret getter must not run");
      },
    });

    assertEquals(sanitizeTelemetryAttributes(attributes), {
      safe: "value",
      detail: "[REDACTED]",
      apiKey: "[REDACTED]",
    });
  });

  it("returns an empty safe attribute record when enumeration is hostile", () => {
    const attributes = new Proxy({}, {
      ownKeys() {
        throw new Error("hostile ownKeys");
      },
    });

    assertEquals(sanitizeTelemetryAttributes(attributes), {});
  });

  it("preserves numeric semantic token counts while redacting token secrets", () => {
    const attributes: Record<string, TelemetryAttributeValue> = {
      "gen_ai.usage.input_tokens": 2,
      "gen_ai.usage.output_tokens": 3,
      "gen_ai.usage.total_tokens": 5,
      token: 12345,
      "gen_ai.usage.prompt_tokens": "secret",
    };

    assertEquals(
      sanitizeTelemetryAttributes(attributes),
      {
        "gen_ai.usage.input_tokens": 2,
        "gen_ai.usage.output_tokens": 3,
        "gen_ai.usage.total_tokens": 5,
        token: "[REDACTED]",
        "gen_ai.usage.prompt_tokens": "[REDACTED]",
      },
    );
  });

  it("preserves numeric GenAI token latency measures while redacting token secrets", () => {
    const attributes: Record<string, TelemetryAttributeValue> = {
      "gen_ai.server.time_to_first_token": 0.42,
      "gen_ai.server.time_per_output_token": 0.013,
      "gen_ai.server.time_to_first_token_source": "run-token",
      refresh_token: 0.42,
    };

    assertEquals(
      sanitizeTelemetryAttributes(attributes),
      {
        "gen_ai.server.time_to_first_token": 0.42,
        "gen_ai.server.time_per_output_token": 0.013,
        "gen_ai.server.time_to_first_token_source": "[REDACTED]",
        refresh_token: "[REDACTED]",
      },
    );
  });

  it("sanitizes values with hostile prototype inspection without throwing", () => {
    let proxyTrapCalls = 0;
    const hostile = new Proxy({}, {
      getPrototypeOf() {
        proxyTrapCalls++;
        throw new Error("prototype unavailable");
      },
      get() {
        proxyTrapCalls++;
        throw new Error("property unavailable");
      },
      getOwnPropertyDescriptor() {
        proxyTrapCalls++;
        throw new Error("descriptor unavailable");
      },
      ownKeys() {
        proxyTrapCalls++;
        throw new Error("keys unavailable");
      },
    });

    const sanitized = sanitizeErrorForTelemetry(hostile);

    assertEquals(sanitized.name, "Unknown");
    assertEquals(sanitized.message, "Unknown error");
    assertEquals(proxyTrapCalls, 0);
  });

  it("snapshots native errors without invoking project-owned accessors", () => {
    let accessorCalls = 0;
    const hostile = new Error("must stay private");
    Reflect.deleteProperty(hostile, "stack");
    for (const key of ["stack", "message", "name"] as const) {
      Object.defineProperty(hostile, key, {
        configurable: true,
        get(): never {
          accessorCalls += 1;
          throw new Error(`${key} accessor must not run`);
        },
      });
    }

    const sanitized = sanitizeErrorForTelemetry(hostile);

    assertEquals(sanitized.name, "Error");
    assertEquals(sanitized.message, "Unknown error");
    assertEquals(accessorCalls, 0);
  });

  it("classifies only own data error codes without invoking accessors", () => {
    const coded = new Error("temporary network failure");
    Object.defineProperty(coded, "code", {
      configurable: true,
      value: "ECONNRESET",
      writable: true,
    });

    assertEquals(telemetryErrorType(coded), "ECONNRESET");

    let accessorCalls = 0;
    const accessorBacked = new Error("private failure");
    Object.defineProperty(accessorBacked, "code", {
      configurable: true,
      get(): never {
        accessorCalls += 1;
        throw new Error("private code accessor must not run");
      },
    });

    assertEquals(telemetryErrorType(accessorBacked), "Error");
    assertEquals(accessorCalls, 0);
  });

  it("classifies non-Error throws as Unknown", () => {
    assertEquals(
      telemetryErrorType("boom"),
      "Unknown",
      "a bare string throw must not be labelled an Error",
    );
    assertEquals(telemetryErrorType(null), "Unknown", "a null throw must be classified Unknown");
    assertEquals(
      telemetryErrorType({ code: "ECONNRESET" }),
      "Unknown",
      "a plain object must not be classified by its code field",
    );
  });

  it("classifies error codes through a captured RegExp matcher", () => {
    const previousExec = Object.getOwnPropertyDescriptor(RegExp.prototype, "exec");
    const coded = new Error("temporary network failure");
    Object.defineProperty(coded, "code", {
      configurable: true,
      value: "ECONNRESET",
      writable: true,
    });

    try {
      Object.defineProperty(RegExp.prototype, "exec", {
        configurable: true,
        value: () => ["", "secret-error-type@example.com"],
        writable: true,
      });

      assertEquals(telemetryErrorType(coded), "ECONNRESET");
    } finally {
      if (previousExec) {
        Object.defineProperty(RegExp.prototype, "exec", previousExec);
      }
    }
  });

  it("classifies error names through a captured Set matcher", () => {
    const previousHas = Object.getOwnPropertyDescriptor(Set.prototype, "has");
    const named = new Error("application failure");
    Object.defineProperty(named, "name", {
      configurable: true,
      value: "secret-error-name@example.com",
      writable: true,
    });

    try {
      Object.defineProperty(Set.prototype, "has", {
        configurable: true,
        value: () => true,
        writable: true,
      });

      assertEquals(telemetryErrorType(named), "Error");
    } finally {
      if (previousHas) {
        Object.defineProperty(Set.prototype, "has", previousHas);
      }
    }
  });

  it("classifies VeryfrontError status through a safe snapshot", () => {
    assertEquals(
      telemetryErrorType(API_CLIENT_ERROR.create({ detail: "request failed" })),
      "VeryfrontError:500",
    );

    let statusReads = 0;
    const accessorBacked = API_CLIENT_ERROR.create({ detail: "private detail" });
    Object.defineProperty(accessorBacked, "status", {
      configurable: true,
      get(): never {
        statusReads += 1;
        throw new Error("private status accessor must not run");
      },
    });

    assertEquals(telemetryErrorType(accessorBacked), "Error");
    assertEquals(statusReads, 0);
  });

  it("ignores inherited descriptor values without invoking accessors", () => {
    const hostile = new Error("must stay private");
    let errorAccessorCalls = 0;
    Object.defineProperty(hostile, "message", {
      configurable: true,
      get(): never {
        errorAccessorCalls += 1;
        throw new Error("error accessor must not run");
      },
    });

    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "value");
    let inheritedValueCalls = 0;
    let sanitized: Error | undefined;
    Object.defineProperty(Object.prototype, "value", {
      configurable: true,
      get(): never {
        inheritedValueCalls += 1;
        throw new Error("inherited descriptor value must not run");
      },
    });

    try {
      sanitized = sanitizeErrorForTelemetry(hostile);
    } finally {
      if (previous) {
        Object.defineProperty(Object.prototype, "value", previous);
      } else {
        delete (Object.prototype as Record<string, unknown>).value;
      }
    }

    assertEquals(sanitized?.name, "Error");
    assertEquals(sanitized?.message, "Unknown error");
    assertEquals(errorAccessorCalls, 0);
    assertEquals(inheritedValueCalls, 0);
  });

  it("survives inherited property-descriptor poisoning without running the getter", () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "enumerable");
    let getterCalls = 0;
    let sanitized: Error | undefined;
    let failure: unknown;
    Object.defineProperty(Object.prototype, "enumerable", {
      configurable: true,
      get(): never {
        getterCalls += 1;
        throw new Error("inherited descriptor getter must not run");
      },
    });

    try {
      sanitized = sanitizeErrorForTelemetry(new Error("application failure"));
    } catch (error) {
      failure = error;
    } finally {
      if (previous) {
        Object.defineProperty(Object.prototype, "enumerable", previous);
      } else {
        delete (Object.prototype as Record<string, unknown>).enumerable;
      }
    }

    assertEquals(failure, undefined);
    assertEquals(getterCalls, 0);
    assertEquals(sanitized?.name, "Error");
    assertEquals(sanitized?.message, "application failure");
  });

  it("uses captured string slicing while redacting and bounding error messages", () => {
    const previous = Object.getOwnPropertyDescriptor(String.prototype, "slice");
    let sliceCalls = 0;
    let sanitized: Error | undefined;
    let failure: unknown;
    Object.defineProperty(String.prototype, "slice", {
      configurable: true,
      value: () => {
        sliceCalls += 1;
        throw new Error("poisoned String.prototype.slice");
      },
      writable: true,
    });

    try {
      sanitized = sanitizeErrorForTelemetry(
        new Error(
          `https://user:password@example.test/${"x".repeat(MAX_STRING_DISPLAY_LENGTH + 1)}`,
        ),
      );
    } catch (error) {
      failure = error;
    } finally {
      if (previous) Object.defineProperty(String.prototype, "slice", previous);
    }

    assertEquals(failure, undefined);
    assertEquals(sliceCalls, 0);
    assertEquals(sanitized?.name, "Error");
    assertEquals(sanitized?.message.length, MAX_STRING_DISPLAY_LENGTH);
    assertEquals(sanitized?.message.includes("password"), false);
  });

  it("uses captured slicing while bounding flattened attribute keys", () => {
    const previousStringSlice = Object.getOwnPropertyDescriptor(String.prototype, "slice");
    const previousArraySlice = Object.getOwnPropertyDescriptor(Array.prototype, "slice");
    const key = "k".repeat(MAX_TELEMETRY_ATTRIBUTE_KEY_LENGTH + 1);
    let sliceCalls = 0;
    let snapshot: Record<string, TelemetryAttributeValue> | undefined;
    let failure: unknown;
    const poisonedSlice = () => {
      sliceCalls += 1;
      throw new Error("poisoned slice must not run");
    };
    Object.defineProperty(String.prototype, "slice", {
      configurable: true,
      value: poisonedSlice,
      writable: true,
    });
    Object.defineProperty(Array.prototype, "slice", {
      configurable: true,
      value: poisonedSlice,
      writable: true,
    });

    try {
      snapshot = sanitizeTelemetryAttributes({ [key]: "value" });
    } catch (error) {
      failure = error;
    } finally {
      if (previousStringSlice) {
        Object.defineProperty(String.prototype, "slice", previousStringSlice);
      }
      if (previousArraySlice) {
        Object.defineProperty(Array.prototype, "slice", previousArraySlice);
      }
    }

    const retainedKeys = Object.keys(snapshot ?? {});
    assertEquals(failure, undefined);
    assertEquals(sliceCalls, 0);
    assertEquals(retainedKeys.length, 1);
    assertEquals(retainedKeys[0]?.length, MAX_TELEMETRY_ATTRIBUTE_KEY_LENGTH);
    assertEquals(snapshot?.[retainedKeys[0] ?? ""], "value");
  });

  it("never materializes a stack through Error.prepareStackTrace", () => {
    const ErrorWithStackFormatter = Error as ErrorConstructor & {
      prepareStackTrace?: (error: Error, callSites: unknown[]) => unknown;
    };
    const previous = Object.getOwnPropertyDescriptor(ErrorWithStackFormatter, "prepareStackTrace");
    let formatterCalls = 0;
    let sanitized: Error | undefined;
    Object.defineProperty(ErrorWithStackFormatter, "prepareStackTrace", {
      configurable: true,
      value: () => {
        formatterCalls += 1;
        throw new Error("prepareStackTrace must not run");
      },
      writable: true,
    });

    try {
      sanitized = sanitizeErrorForTelemetry(new Error("application failure"));
    } finally {
      if (previous) {
        Object.defineProperty(ErrorWithStackFormatter, "prepareStackTrace", previous);
      } else {
        Reflect.deleteProperty(ErrorWithStackFormatter, "prepareStackTrace");
      }
    }

    assertEquals(formatterCalls, 0);
    assertEquals(sanitized?.message, "application failure");
    assertEquals(typeof sanitized?.stack, "string");
    assertEquals(sanitized?.stack?.includes("application failure"), true);
    assertEquals(sanitized instanceof Error, true);
  });

  it("preserves a real thrown error's stack", () => {
    function telemetryStackProbeFrame(): never {
      throw new Error("stack round trip");
    }

    let thrown: unknown;
    try {
      telemetryStackProbeFrame();
    } catch (error) {
      thrown = error;
    }

    const sanitized = sanitizeErrorForTelemetry(thrown);

    assertEquals(sanitized.message, "stack round trip");
    assertEquals(typeof sanitized.stack, "string");
    assertEquals(sanitized.stack?.includes("telemetryStackProbeFrame"), true);
  });

  it("suppresses the stack when the error only classifies the failure", () => {
    function telemetryStackProbeFrame(): never {
      throw new Error("stack suppression");
    }

    let thrown: unknown;
    try {
      telemetryStackProbeFrame();
    } catch (error) {
      thrown = error;
    }

    assertEquals(
      sanitizeErrorForTelemetry(thrown, "withoutStack").stack,
      undefined,
      "withoutStack must not export reporting-site frames",
    );
    assertEquals(
      typeof sanitizeErrorForTelemetry(thrown).stack,
      "string",
      "withStack must keep the failure frames",
    );
    assertEquals(
      sanitizeErrorForTelemetry(thrown).stack?.includes("telemetryStackProbeFrame"),
      true,
      "withStack must keep the probe frame",
    );
  });

  it("names non-Error telemetry snapshots from the supplied classification", () => {
    assertEquals(
      sanitizeErrorForTelemetry("boom", "withoutStack", "ECONNRESET").name,
      "ECONNRESET",
      "safeName becomes the snapshot name for non-Error values",
    );
    assertEquals(
      sanitizeErrorForTelemetry("boom", "withoutStack").name,
      "Unknown",
      "an omitted safeName still falls back to Unknown",
    );
    assertEquals(
      sanitizeErrorForTelemetry(
        "boom",
        "withoutStack",
        "x".repeat(LOG_PREVIEW_MAX_LENGTH_CHARS + 50),
      )
        .name.length,
      LOG_PREVIEW_MAX_LENGTH_CHARS,
      "safeName is truncated to the preview cap",
    );
    assertEquals(
      sanitizeErrorForTelemetry(new Error("real"), "withoutStack", "ECONNRESET").name,
      "Error",
      "a real error keeps its own name over safeName",
    );
  });

  it("bounds a real thrown error's stack", () => {
    const source = new Error("bounded stack");
    const nativeStack = source.stack ?? "";
    Object.defineProperty(source, "message", {
      configurable: true,
      value: "bounded stack",
      writable: true,
    });

    const sanitized = sanitizeErrorForTelemetry(source);

    assertEquals(typeof sanitized.stack, "string");
    assertEquals((sanitized.stack ?? "").length <= MAX_STRING_DISPLAY_LENGTH, true);
    assertEquals(nativeStack.length > 0, true);
  });

  it("fails closed for a stack accessor it did not install", () => {
    const source = new Error("hostile stack accessor");
    let getterCalls = 0;
    Object.defineProperty(source, "stack", {
      configurable: true,
      get() {
        getterCalls += 1;
        return "attacker controlled stack";
      },
    });

    const sanitized = sanitizeErrorForTelemetry(source);

    assertEquals(getterCalls, 0);
    assertEquals(sanitized.message, "hostile stack accessor");
    assertEquals(sanitized.stack, undefined);
  });

  it("skips the stack rather than let header formatting run a message accessor", () => {
    const source = new Error("formatting trigger");
    let messageCalls = 0;
    Object.defineProperty(source, "message", {
      configurable: true,
      get(): never {
        messageCalls += 1;
        throw new Error("message accessor must not run");
      },
    });

    const sanitized = sanitizeErrorForTelemetry(source);

    assertEquals(messageCalls, 0);
    assertEquals(sanitized.stack, undefined);
  });

  it("does not trust Error.isError when probing stack descriptor behavior", async () => {
    const ErrorWithStackFormatter = Error as ErrorConstructor & {
      isError?: unknown;
      prepareStackTrace?: (error: Error, callSites: unknown[]) => unknown;
    };
    const previousIsError = Object.getOwnPropertyDescriptor(ErrorWithStackFormatter, "isError");
    const previousFormatter = Object.getOwnPropertyDescriptor(
      ErrorWithStackFormatter,
      "prepareStackTrace",
    );
    const previousValue = Object.getOwnPropertyDescriptor(Object.prototype, "value");
    let isErrorCalls = 0;
    let formatterCalls = 0;
    let inheritedValueCalls = 0;
    const fakeIsError = () => {
      isErrorCalls += 1;
      return true;
    };
    const hostileFormatter = () => {
      formatterCalls += 1;
      throw new Error("prepareStackTrace must not run");
    };
    Object.defineProperty(ErrorWithStackFormatter, "isError", {
      configurable: true,
      value: fakeIsError,
      writable: true,
    });
    Object.defineProperty(ErrorWithStackFormatter, "prepareStackTrace", {
      configurable: true,
      value: hostileFormatter,
      writable: true,
    });
    Object.defineProperty(Object.prototype, "value", {
      configurable: true,
      get(): never {
        inheritedValueCalls += 1;
        throw new Error("inherited descriptor value must not run");
      },
    });

    let sanitized: Error | undefined;
    let restoredFormatter: unknown;
    try {
      const isolated = await import("./telemetry-error.ts?hostile-stack-capability-flags");
      restoredFormatter = Object.getOwnPropertyDescriptor(
        ErrorWithStackFormatter,
        "prepareStackTrace",
      )?.value;
      sanitized = isolated.sanitizeErrorForTelemetry(new Error("application failure"));
    } finally {
      if (previousValue) {
        Object.defineProperty(Object.prototype, "value", previousValue);
      } else {
        delete (Object.prototype as Record<string, unknown>).value;
      }
      if (previousFormatter) {
        Object.defineProperty(ErrorWithStackFormatter, "prepareStackTrace", previousFormatter);
      } else {
        Reflect.deleteProperty(ErrorWithStackFormatter, "prepareStackTrace");
      }
      if (previousIsError) {
        Object.defineProperty(ErrorWithStackFormatter, "isError", previousIsError);
      } else {
        delete (ErrorWithStackFormatter as unknown as { isError?: unknown }).isError;
      }
    }

    assertEquals(restoredFormatter, hostileFormatter);
    assertEquals(isErrorCalls, 0);
    assertEquals(formatterCalls, 0);
    assertEquals(inheritedValueCalls, 0);
    assertEquals(sanitized?.name, "Error");
    assertEquals(sanitized?.message, "application failure");
  });

  it("groups safe built-in, DOM, custom, and framework errors", () => {
    class CustomError extends Error {}
    class HostileConstructorError extends Error {}
    class NamedCustomError extends Error {
      constructor(message: string) {
        super(message);
        this.name = "NamedCustomError";
      }
    }

    let constructorReads = 0;
    Object.defineProperty(HostileConstructorError.prototype, "constructor", {
      configurable: true,
      get(): never {
        constructorReads += 1;
        throw new Error("custom constructor getter must not run");
      },
    });

    const aggregate = sanitizeErrorForTelemetry(
      new AggregateError([new Error("nested secret")], "aggregate failure"),
    );
    const custom = sanitizeErrorForTelemetry(new CustomError("custom failure"));
    const hostileConstructor = sanitizeErrorForTelemetry(
      new HostileConstructorError("hostile constructor failure"),
    );
    const named = sanitizeErrorForTelemetry(new NamedCustomError("named failure"));
    const dom = sanitizeErrorForTelemetry(new DOMException("request stopped", "AbortError"));
    const framework = sanitizeErrorForTelemetry(
      API_CLIENT_ERROR.create({ detail: "upstream unavailable" }),
    );

    assertEquals(aggregate.name, "AggregateError");
    assertEquals(aggregate.message, "aggregate failure");
    assertEquals(custom.name, "CustomError");
    assertEquals(custom.message, "custom failure");
    assertEquals(hostileConstructor.name, "Error");
    assertEquals(hostileConstructor.message, "hostile constructor failure");
    assertEquals(named.name, "NamedCustomError");
    assertEquals(named.message, "named failure");
    assertEquals(
      dom.name,
      isNativeErrorWithoutHooks(new DOMException()) ? "DOMException" : "Unknown",
    );
    assertEquals(
      dom.message,
      isNativeErrorWithoutHooks(new DOMException()) ? "" : "Unknown error",
    );
    assertEquals(framework.name, "VeryfrontError");
    assertEquals(framework.message, "upstream unavailable");
    assertEquals(constructorReads, 0);
  });

  it("preserves native errors when the standard Error.isError entry point is unavailable", async () => {
    const previous = Object.getOwnPropertyDescriptor(Error, "isError");
    let proxyTrapCalls = 0;
    Object.defineProperty(Error, "isError", {
      configurable: true,
      value: undefined,
      writable: true,
    });

    try {
      const isolated = await import("./telemetry-error.ts?without-hook-free-error-brand-check");
      const native = isolated.sanitizeErrorForTelemetry(new Error("must stay opaque"));
      const proxy = isolated.sanitizeErrorForTelemetry(
        new Proxy({}, {
          get(): never {
            proxyTrapCalls += 1;
            throw new Error("get trap must not run");
          },
          getOwnPropertyDescriptor(): never {
            proxyTrapCalls += 1;
            throw new Error("descriptor trap must not run");
          },
          getPrototypeOf(): never {
            proxyTrapCalls += 1;
            throw new Error("prototype trap must not run");
          },
          ownKeys(): never {
            proxyTrapCalls += 1;
            throw new Error("keys trap must not run");
          },
        }),
      );

      assertEquals(native.name, "Error");
      assertEquals(native.message, "must stay opaque");
      assertEquals(proxy.name, "Unknown");
      assertEquals(proxy.message, "Unknown error");
      assertEquals(proxyTrapCalls, 0);
    } finally {
      if (previous) {
        Object.defineProperty(Error, "isError", previous);
      } else {
        delete (Error as unknown as { isError?: unknown }).isError;
      }
    }
  });

  it("deeply detaches structured data and sanitizes every serialized string", () => {
    const date = new Date("2025-01-02T03:04:05.000Z");
    const url = new URL("https://user:password@example.test/path?token=secret");
    const cycle: Record<string, unknown> = { safe: "cycle" };
    cycle.self = cycle;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "value", {
      enumerable: true,
      get() {
        throw new Error("hostile getter");
      },
    });

    const snapshot = sanitizeStructuredTelemetryData({
      message: "failed https://user:password@example.test/path?access_token=secret",
      apiKey: "must-not-be-read",
      date,
      url,
      scalarJson: {
        toJSON: () => "https://example.test/path?token=secret",
      },
      cycle,
      hostile,
    }) as Record<string, unknown>;

    assertEquals(String(snapshot.message).includes("secret"), false);
    assertEquals(snapshot.apiKey, "[REDACTED]");
    assertEquals(snapshot.date instanceof Date, true);
    assertEquals(snapshot.date === date, false);
    assertEquals(snapshot.url instanceof URL, true);
    assertEquals(snapshot.url === url, false);
    assertEquals((snapshot.url as URL).href.includes("secret"), false);
    assertEquals(String(snapshot.scalarJson).includes("secret"), false);
    assertEquals((snapshot.cycle as Record<string, unknown>).self, "[REDACTED]");
    assertEquals((snapshot.hostile as Record<string, unknown>).value, "[REDACTED]");

    const snapshotDate = snapshot.date as Date;
    snapshotDate.setUTCFullYear(2030);
    assertEquals(date.getUTCFullYear(), 2025);
    assertExists(snapshot.scalarJson);
  });

  it("redacts structured Error proxies without invoking traps", () => {
    let trapCalls = 0;
    const proxy = new Proxy(new Error("must stay private"), {
      get(): never {
        trapCalls += 1;
        throw new Error("get trap must not run");
      },
      getOwnPropertyDescriptor(): never {
        trapCalls += 1;
        throw new Error("descriptor trap must not run");
      },
      getPrototypeOf(): never {
        trapCalls += 1;
        throw new Error("prototype trap must not run");
      },
      ownKeys(): never {
        trapCalls += 1;
        throw new Error("ownKeys trap must not run");
      },
    });

    assertEquals(sanitizeStructuredTelemetryData(proxy) as unknown, "[REDACTED]");
    assertEquals(trapCalls, 0);
  });

  it("snapshots structured native errors without invoking field accessors", () => {
    const hostile = new Error("must stay private");
    Reflect.deleteProperty(hostile, "stack");
    let accessorCalls = 0;
    for (const key of ["message", "name", "stack"] as const) {
      Object.defineProperty(hostile, key, {
        configurable: true,
        get(): never {
          accessorCalls += 1;
          throw new Error(`${key} accessor must not run`);
        },
      });
    }

    assertEquals(sanitizeStructuredTelemetryData(hostile), {
      message: "Unknown error",
      name: "Error",
      stack: undefined,
    });
    assertEquals(accessorCalls, 0);
  });

  it("bounds flattened attribute count, keys, strings, and arrays", () => {
    const attributes: Record<string, TelemetryAttributeValue> = {
      first: "x".repeat(MAX_TRACE_ATTRIBUTE_VALUE_SIZE + 100),
      array: Array.from({ length: 200 }, () => "value"),
    };
    for (let index = 0; index < MAX_TELEMETRY_ATTRIBUTE_COUNT + 20; index++) {
      attributes[`attribute.${index}`] = index;
    }

    const snapshot = sanitizeTelemetryAttributes(attributes);
    assertEquals(Object.keys(snapshot).length, MAX_TELEMETRY_ATTRIBUTE_COUNT);
    assertEquals(
      (snapshot.first as string).length,
      MAX_TRACE_ATTRIBUTE_VALUE_SIZE,
    );
    assertEquals(snapshot.array, "[REDACTED]");
  });

  it("redacts credentials inside under-cap array attribute values", () => {
    const result = sanitizeTelemetryAttributeValue("urls", [
      "https://user:password@example.test/path?token=secret",
      "plain",
    ]);

    assertEquals(Array.isArray(result), true, "under-cap arrays stay arrays");
    const values = result as readonly string[];
    assertEquals(
      values[0]?.includes("password"),
      false,
      "URL credentials in array elements are redacted",
    );
    assertEquals(
      values[0]?.includes("secret"),
      false,
      "query-string secrets in array elements are redacted",
    );
    assertEquals(values[1], "plain", "safe elements pass through");
    assertEquals(
      sanitizeTelemetryAttributeValue("sizes", [1, Number.NaN]),
      "[REDACTED]",
      "non-finite numbers force the whole array to be redacted",
    );
  });

  it("bounds structured telemetry returned by custom serializers", () => {
    let calls = 0;
    const wide = {
      toJSON() {
        calls++;
        return Array.from(
          { length: MAX_STRUCTURED_TELEMETRY_CONTAINER_ENTRIES + 1 },
          (_, index) => index,
        );
      },
    };

    assertEquals(sanitizeStructuredTelemetryData(wide) as unknown, "[REDACTED]");
    assertEquals(calls, 1);
    assertEquals(
      sanitizeStructuredTelemetryData("x".repeat(MAX_STRING_DISPLAY_LENGTH + 100)).length,
      MAX_STRING_DISPLAY_LENGTH,
    );
  });

  it("bounds own string-valued error messages and stacks", () => {
    const source = new Error("x".repeat(MAX_STRING_DISPLAY_LENGTH + 100));
    Object.defineProperty(source, "stack", {
      configurable: true,
      value: "s".repeat(MAX_STRING_DISPLAY_LENGTH + 100),
      writable: true,
    });

    const snapshot = sanitizeErrorForTelemetry(source);

    assertEquals(snapshot.message.length, MAX_STRING_DISPLAY_LENGTH);
    assertEquals(snapshot.stack?.length, MAX_STRING_DISPLAY_LENGTH);
  });

  describe("wrapped causes", () => {
    it("classifies a provider stream failure and its private cause", () => {
      const failure = createRuntimeProviderStreamFailure(
        new RangeError("partial_json exceeded for private@example.com"),
      );

      assertEquals(telemetryErrorType(failure), "RuntimeProviderStreamFailure");
      assertEquals(telemetryErrorCauseType(failure), "RangeError");
      assertEquals(
        telemetryErrorType(Object.assign(new Error("x"), { name: "RuntimeProviderStreamFailure" })),
        "Error",
        "a lookalike name must not claim the provider stream failure type",
      );
    });

    it("classifies a native cause without running accessors", () => {
      const coded = Object.assign(new Error("reset"), { code: "ECONNRESET" });
      assertEquals(telemetryErrorCauseType(new TypeError("read", { cause: coded })), "ECONNRESET");
      assertEquals(telemetryErrorCauseType(new Error("no cause")), undefined);

      let accessorCalls = 0;
      const accessorBacked = new Error("outer");
      Object.defineProperty(accessorBacked, "cause", {
        get() {
          accessorCalls++;
          return new RangeError("hidden");
        },
      });
      assertEquals(telemetryErrorCauseType(accessorBacked), undefined);
      assertEquals(summarizeErrorCausesForLog(accessorBacked), undefined);
      assertEquals(accessorCalls, 0);
    });

    it("reads a recorded diagnostic cause without changing the error's own classification", () => {
      const failure = new Error("Provider stream failed");
      recordStreamFailureDiagnosticCause(
        failure,
        new RangeError("Anthropic partial_json exceeded 4096 deltas"),
      );

      assertEquals(telemetryErrorCauseType(failure), "RangeError");
      assertEquals(summarizeErrorCausesForLog(failure), [{
        name: "RangeError",
        message: "Anthropic partial_json exceeded 4096 deltas",
      }]);
      // Diagnostics only: the error is not marked provider-owned and exposes no cause.
      assertEquals(telemetryErrorType(failure), "Error");
      assertEquals(readRuntimeProviderStreamFailureCause(failure), { found: false });
      assertEquals(Object.hasOwn(failure, "cause"), false);
      assertEquals(readStreamFailureDiagnosticCause(new Error("unrecorded")), { found: false });
      assertEquals(readStreamFailureDiagnosticCause("not an object"), { found: false });
    });

    it("summarizes a bounded, cycle-safe cause chain for logs", () => {
      const inner = Object.assign(new Error("y".repeat(5000)), { code: "ECONNRESET" });
      const middle = new TypeError("error reading a body from connection", { cause: inner });
      (inner as { cause?: unknown }).cause = middle;
      const summary = summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(middle));

      assertExists(summary);
      assertEquals(summary.length, 2);
      assertEquals(summary[0], {
        name: "TypeError",
        message: "error reading a body from connection",
      });
      // Arbitrary cause text is never logged; only fixed classifications are.
      assertEquals(summary[1], { name: "Error", code: "ECONNRESET", messageRedacted: true });
      assertEquals(
        summarizeErrorCausesForLog(createRuntimeProviderStreamFailure("bare string")),
        [{ name: "Unknown", messageRedacted: true }],
      );
    });

    it("reaches an exact diagnostic through a provider error wrapper", () => {
      const limit = new RangeError(
        "Anthropic retained content exceeded 8192 empty fragments (text delta)",
      );
      const wrapper = new Error(
        "anthropic request failed: invalid successful stream (Anthropic retained content exceeded 8192 empty fragments (text delta))",
        { cause: limit },
      );
      assertEquals(summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(wrapper)), [
        { name: "Error", messageRedacted: true },
        {
          name: "RangeError",
          message: "Anthropic retained content exceeded 8192 empty fragments (text delta)",
        },
      ]);
    });

    it("records a fixed successful-stream parser issue without exposing provider text", () => {
      const failure = new ProviderRequestError({
        provider: "openai",
        status: 200,
        retryable: false,
        message: "OpenAI request failed: invalid successful stream (tool call was incomplete)",
      });
      assertEquals(summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(failure)), [{
        name: "ProviderRequestError",
        provider: "openai",
        status: 200,
        retryable: false,
        streamIssue: "tool call was incomplete",
        messageRedacted: true,
      }]);
    });

    it("records fixed Responses argument and terminal validation issues while retaining redaction", () => {
      for (
        const issue of [
          "function call arguments were not valid JSON object text",
          "completed function-call arguments name changed",
          "terminal response status did not match its event type",
        ]
      ) {
        const failure = new ProviderRequestError({
          provider: "openai",
          status: 200,
          retryable: false,
          message: `openai request failed: invalid successful stream (${issue})`,
        });
        assertEquals(summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(failure)), [{
          name: "ProviderRequestError",
          provider: "openai",
          status: 200,
          retryable: false,
          streamIssue: issue,
          messageRedacted: true,
        }]);
      }
    });

    it("retains exact compile-time parser limits but rejects altered values", () => {
      const issues = [
        "choice delta content exceeded 4096 parts",
        "stream exceeded 1024 tool calls",
        "tool call arguments exceeded 1048576 UTF-8 bytes",
        "tool call arguments exceeded 4096 fragments",
        "function call arguments exceeded 1048576 UTF-8 bytes",
        "function call arguments exceeded 4096 fragments",
        "message snapshot exceeded 8388608 UTF-8 bytes",
        "raw response metadata exceeded 8388608 UTF-8 bytes",
        "stream exceeded 4096 content parts",
        "stream exceeded 4096 output items",
      ];
      for (const issue of [...issues, "stream exceeded 4097 output items"]) {
        const error = new ProviderRequestError({
          provider: "openai",
          status: 200,
          retryable: false,
          message: `openai request failed: invalid successful stream (${issue})`,
        });
        const cause = summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(error))?.[0];
        assertEquals(cause?.streamIssue, issues.includes(issue) ? issue : undefined);
        assertEquals(cause?.messageRedacted, true);
      }
    });

    it("withholds unknown, altered and credential-bearing stream issue text", () => {
      for (
        const message of [
          "OpenAI request failed: invalid successful stream (synthetic-secret)",
          "OpenAI request failed: invalid successful stream (tool call was incomplete synthetic-secret)",
          "synthetic-secret request failed: invalid successful stream (tool call was incomplete)",
        ]
      ) {
        const failure = new ProviderRequestError({
          provider: "openai",
          status: 200,
          retryable: false,
          message,
        });
        assertEquals(summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(failure)), [{
          name: "ProviderRequestError",
          provider: "openai",
          status: 200,
          retryable: false,
          messageRedacted: true,
        }]);
      }
    });

    it("records distinct fixed Anthropic stream parser issues in safe telemetry", () => {
      const jsonFailure = createClassifiedProviderStreamProtocolError({
        provider: "anthropic",
        status: 200,
        retryable: false,
        message:
          "anthropic request failed: invalid successful stream (tool call arguments were not valid JSON object text)",
      }, "tool call arguments were not valid JSON object text");
      const sequenceFailure = createClassifiedProviderStreamProtocolError({
        provider: "anthropic",
        status: 200,
        retryable: false,
        message:
          "anthropic request failed: invalid successful stream (message_delta was out of sequence)",
      }, "message_delta was out of sequence");
      const a = summarizeErrorCausesForLog(
        createRuntimeProviderStreamFailure(jsonFailure),
      );
      const b = summarizeErrorCausesForLog(
        createRuntimeProviderStreamFailure(sequenceFailure),
      );
      assertEquals(a, [{
        name: "ProviderStreamProtocolError",
        provider: "anthropic",
        status: 200,
        retryable: false,
        streamIssue: "tool call arguments were not valid JSON object text",
        messageRedacted: true,
      }]);
      assertEquals(b, [{
        name: "ProviderStreamProtocolError",
        provider: "anthropic",
        status: 200,
        retryable: false,
        streamIssue: "message_delta was out of sequence",
        messageRedacted: true,
      }]);
    });

    it("records fixed Anthropic lifecycle and limit issues while retaining redaction", () => {
      for (
        const issue of [
          "stream ended before a terminal marker",
          "stream ended with unfinished content blocks",
          "content block index was reused",
          "Anthropic retained content exceeded 16777216 UTF-8 bytes (content block)",
        ]
      ) {
        const failure = createClassifiedProviderStreamProtocolError({
          provider: "anthropic",
          status: 200,
          retryable: false,
          message: `anthropic request failed: invalid successful stream (${issue})`,
        }, issue);
        assertEquals(
          summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(failure)),
          [{
            name: "ProviderStreamProtocolError",
            provider: "anthropic",
            status: 200,
            retryable: false,
            streamIssue: issue,
            messageRedacted: true,
          }],
        );
      }
    });

    it("records Anthropic stream issues with veryfront-cloud provider label", () => {
      const failure = createClassifiedProviderStreamProtocolError({
        provider: "anthropic",
        status: 200,
        retryable: false,
        message:
          "veryfront-cloud request failed: invalid successful stream (message_start was out of sequence)",
      }, "message_start was out of sequence");
      assertEquals(
        summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(failure)),
        [{
          name: "ProviderStreamProtocolError",
          provider: "anthropic",
          status: 200,
          retryable: false,
          streamIssue: "message_start was out of sequence",
          messageRedacted: true,
        }],
      );
    });

    it("withholds Anthropic stream issues not in trusted provenance", () => {
      for (
        const message of [
          "anthropic request failed: invalid successful stream (synthetic-secret)",
          "anthropic request failed: invalid successful stream (message_delta was out of sequence synthetic-secret)",
          "synthetic-secret request failed: invalid successful stream (message_delta was out of sequence)",
        ]
      ) {
        const failure = new ProviderStreamProtocolError({
          provider: "anthropic",
          status: 200,
          retryable: false,
          message,
        });
        // No recordStreamProtocolClassification call: simulates untrusted error.
        assertEquals(
          summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(failure)),
          [{
            name: "ProviderStreamProtocolError",
            provider: "anthropic",
            status: 200,
            retryable: false,
            messageRedacted: true,
          }],
        );
      }
    });

    it("rejects forged plain Error lookalikes with allowlisted Anthropic messages", () => {
      const forged = Object.assign(
        new Error(
          "anthropic request failed: invalid successful stream (message_delta was out of sequence)",
        ),
        {
          name: "ProviderStreamProtocolError",
          provider: "anthropic",
          status: 200,
          retryable: false,
        },
      );
      // No trusted provenance: forged error must not produce streamIssue.
      const causes = summarizeErrorCausesForLog(
        createRuntimeProviderStreamFailure(forged),
      );
      assertEquals(causes?.[0]?.streamIssue, undefined);
    });

    it("rejects Anthropic errors with message accessors", () => {
      const hostile = new ProviderStreamProtocolError({
        provider: "anthropic",
        status: 200,
        retryable: false,
        message: "stub",
      });
      Object.defineProperty(hostile, "message", {
        configurable: true,
        get() {
          return "anthropic request failed: invalid successful stream (message_delta was out of sequence)";
        },
      });
      // No trusted provenance recorded.
      const causes = summarizeErrorCausesForLog(
        createRuntimeProviderStreamFailure(hostile),
      );
      assertEquals(causes?.[0]?.streamIssue, undefined);
    });

    it("rejects Anthropic error proxies", () => {
      let trapCalls = 0;
      const real = new ProviderStreamProtocolError({
        provider: "anthropic",
        status: 200,
        retryable: false,
        message:
          "anthropic request failed: invalid successful stream (message_delta was out of sequence)",
      });
      const proxy = new Proxy(real, {
        get(target, prop, receiver) {
          trapCalls++;
          return Reflect.get(target, prop, receiver);
        },
      });
      // Proxy wraps a real error but the WeakMap key is the proxy, not the target.
      const causes = summarizeErrorCausesForLog(
        createRuntimeProviderStreamFailure(proxy),
      );
      assertEquals(causes?.[0]?.streamIssue, undefined);
      assertEquals(trapCalls, 0, "proxy traps must not be invoked");
    });

    it("logs only allowlisted error names and transient codes", () => {
      const customName = Object.assign(new Error("x"), { name: "CustomerAcme123Error" });
      const customCode = Object.assign(new Error("x"), { code: "account-123456" });
      const transientCode = Object.assign(new Error("x"), { code: "ECONNRESET" });
      const summarize = (cause: unknown) =>
        summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(cause));

      assertEquals(summarize(customName), [{ name: "Error", messageRedacted: true }]);
      assertEquals(summarize(customCode), [{ name: "Error", messageRedacted: true }]);
      assertEquals(summarize(transientCode), [
        { name: "Error", code: "ECONNRESET", messageRedacted: true },
      ]);
    });

    it("logs bounded provider request diagnostics from wrapped model stream failures", async () => {
      const providerError = new ProviderRequestError({
        provider: "mistral",
        status: 401,
        message: "Provider request failed with key sk-private and prompt text",
        retryable: false,
      });
      const model: ModelRuntime<Record<string, never>> = {
        provider: "veryfront-cloud",
        modelId: "mistral-small-2503",
        doGenerate: () => Promise.reject(new Error("Unexpected generate")),
        doStream: () => Promise.reject(providerError),
      };

      const wrapped = withRuntimeProviderStreamErrorProvenance(model);
      const failure = await assertRejects(() => Promise.resolve(wrapped.doStream({})));

      assertEquals(summarizeErrorCausesForLog(failure), [{
        name: "ProviderRequestError",
        provider: "mistral",
        status: 401,
        retryable: false,
        messageRedacted: true,
      }]);
    });

    it("keeps bounded gateway provenance while redacting provider failure content", () => {
      const failure = Object.assign(
        new ProviderRequestError({
          provider: "openai",
          status: 503,
          message: "secret upstream body",
          retryable: true,
        }),
        {
          viaVeryfrontGateway: true,
          requestUrl: "https://user:secret@api.openai.com/v1/chat?token=secret",
          nativeCode: "secret",
        },
      );
      assertEquals(summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(failure)), [{
        name: "ProviderRequestError",
        provider: "openai",
        status: 503,
        retryable: true,
        viaVeryfrontGateway: true,
        requestOrigin: "openai",
        messageRedacted: true,
      }]);
    });

    it("classifies only exact public endpoints without inferring gateway provenance", () => {
      for (
        const [requestUrl, requestOrigin] of [
          ["https://api.openai.com/v1/responses", "openai"],
          ["https://api.anthropic.com/v1/messages", "anthropic"],
          ["https://generativelanguage.googleapis.com/private?key=secret", "google"],
        ] as const
      ) {
        const error = Object.assign(new Error("secret"), { requestUrl });
        assertEquals(summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(error)), [{
          name: "Error",
          requestOrigin,
          messageRedacted: true,
        }]);
      }
      for (
        const requestUrl of [
          "not a URL",
          "https://api.openai.com.customer.example/private",
          "https://api.openai.com/" + "x".repeat(8192),
        ]
      ) {
        const error = Object.assign(new Error("secret"), { requestUrl });
        assertEquals(summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(error)), [{
          name: "Error",
          messageRedacted: true,
        }]);
      }
    });

    it("omits unknown request origins and never invokes provenance accessors", () => {
      let calls = 0;
      const failure = new Error("secret");
      Object.defineProperty(failure, "viaVeryfrontGateway", {
        get() {
          calls++;
          return true;
        },
      });
      Object.defineProperty(failure, "requestUrl", {
        get() {
          calls++;
          return "https://api.openai.com";
        },
      });
      assertEquals(summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(failure)), [{
        name: "Error",
        messageRedacted: true,
      }]);
      assertEquals(calls, 0);
      const custom = Object.assign(new Error("secret"), {
        requestUrl: "https://secret.customer.example/private?token=secret",
        viaVeryfrontGateway: "true",
      });
      assertEquals(summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(custom)), [{
        name: "Error",
        messageRedacted: true,
      }]);
    });

    it("logs only safe structured fields from a rejected provider request", async () => {
      const body = JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "invalid_tool_schema",
          param: "tools[0].function.parameters",
          message: "Private prompt and key sk-private were rejected",
          request: "private request body",
        },
      });
      const providerError = await buildProviderError("openai", new Response(body, { status: 400 }));
      const result = summarizeErrorCausesForLog(
        createRuntimeProviderStreamFailure(providerError),
      );

      assertEquals(result, [{
        name: "ProviderRequestError",
        provider: "openai",
        status: 400,
        retryable: false,
        providerErrorType: "invalid_request_error",
        providerErrorCode: "invalid_tool_schema",
        providerErrorParam: "tools[0].function.parameters",
        messageRedacted: true,
      }]);
      assertEquals(JSON.stringify(result).includes("sk-private"), false);
      assertEquals(JSON.stringify(providerError).includes("private request body"), false);
    });

    it("falls back to the Google status when the envelope code is numeric", async () => {
      const body = JSON.stringify({
        error: { code: 400, status: "INVALID_ARGUMENT", message: "private" },
      });
      const providerError = await buildProviderError("google", new Response(body, { status: 400 }));
      const summary = summarizeErrorCausesForLog(
        createRuntimeProviderStreamFailure(providerError),
      );
      assertEquals(summary?.[0]?.providerErrorCode, "INVALID_ARGUMENT");
    });

    it("keeps malformed or unsafe provider details at status-only diagnostics", async () => {
      const bodies = [
        "not-json",
        JSON.stringify({
          error: {
            type: "sk-private",
            code: "sk-private",
            param: "tools[0].function.parameters.secret-key",
            message: "private",
          },
        }),
      ];
      for (const body of bodies) {
        const providerError = await buildProviderError(
          "openai",
          new Response(body, { status: 400 }),
        );
        assertEquals(
          summarizeErrorCausesForLog(
            createRuntimeProviderStreamFailure(providerError),
          ),
          [{
            name: "ProviderRequestError",
            provider: "openai",
            status: 400,
            retryable: false,
            messageRedacted: true,
          }],
        );
      }
    });

    it("ignores lookalike diagnostic fields on an uncaptured provider error", () => {
      const providerError = new ProviderRequestError({
        provider: "openai",
        status: 400,
        message: "Private request failed",
        retryable: false,
      });
      Object.defineProperty(providerError, "providerErrorCode", {
        get() {
          throw new Error("Untrusted diagnostic getter must not run");
        },
      });

      assertEquals(
        summarizeErrorCausesForLog(
          createRuntimeProviderStreamFailure(providerError),
        ),
        [{
          name: "ProviderRequestError",
          provider: "openai",
          status: 400,
          retryable: false,
          messageRedacted: true,
        }],
      );
    });

    it("logs rate-limit retryability and normalizes statusCode to status", () => {
      const rateLimit = new ProviderRateLimitError({
        provider: "openai",
        status: 429,
        message: "Provider request failed with status 429",
        retryable: true,
      });
      const statusCode = Object.assign(new Error("request failed"), {
        statusCode: 503,
        retryable: true,
      });
      const summarize = (cause: unknown) =>
        summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(cause));

      assertEquals(summarize(rateLimit), [{
        name: "ProviderRateLimitError",
        provider: "openai",
        status: 429,
        retryable: true,
        messageRedacted: true,
      }]);
      assertEquals(summarize(statusCode), [{
        name: "Error",
        status: 503,
        retryable: true,
        messageRedacted: true,
      }]);
    });

    it("ignores hostile or unbounded provider diagnostics", () => {
      let statusGetterCalls = 0;
      let providerGetterCalls = 0;
      const accessorBacked = new Error("request failed");
      Object.defineProperty(accessorBacked, "status", {
        get() {
          statusGetterCalls++;
          return 401;
        },
      });
      Object.defineProperty(accessorBacked, "statusCode", {
        value: 99,
      });
      Object.defineProperty(accessorBacked, "retryable", {
        value: "true",
      });
      Object.defineProperty(accessorBacked, "provider", {
        get() {
          providerGetterCalls++;
          return "mistral";
        },
      });

      assertEquals(
        summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(accessorBacked)),
        [{ name: "Error", messageRedacted: true }],
      );
      assertEquals(statusGetterCalls, 0);
      assertEquals(providerGetterCalls, 0);
    });

    it("ignores invalid status boundaries and provider proxies", () => {
      let proxyCalls = 0;
      const belowRange = Object.assign(new Error("request failed"), { status: 99 });
      const aboveRange = Object.assign(new Error("request failed"), { statusCode: 600 });
      const nonInteger = Object.assign(new Error("request failed"), { status: 429.5 });
      const proxy = new Proxy(new Error("request failed"), {
        getOwnPropertyDescriptor() {
          proxyCalls++;
          throw new Error("hostile proxy trap");
        },
        get() {
          proxyCalls++;
          throw new Error("hostile proxy trap");
        },
      });
      const summarize = (cause: unknown) =>
        summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(cause));

      assertEquals(summarize(belowRange), [{ name: "Error", messageRedacted: true }]);
      assertEquals(summarize(aboveRange), [{ name: "Error", messageRedacted: true }]);
      assertEquals(summarize(nonInteger), [{ name: "Error", messageRedacted: true }]);
      assertEquals(summarize(proxy), [{ name: "Unknown", messageRedacted: true }]);
      assertEquals(proxyCalls, 0);
    });

    it("logs only allowlisted framework diagnostics, never untrusted cause text", () => {
      const summarize = (message: string) =>
        summarizeErrorCausesForLog(createRuntimeProviderStreamFailure(new RangeError(message)));

      assertEquals(summarize("Anthropic partial_json exceeded 4096 deltas"), [
        { name: "RangeError", message: "Anthropic partial_json exceeded 4096 deltas" },
      ]);
      assertEquals(
        summarize("Anthropic retained content exceeded 8192 empty fragments (text delta)"),
        [{
          name: "RangeError",
          message: "Anthropic retained content exceeded 8192 empty fragments (text delta)",
        }],
      );
      // Shape-only matches are not enough: a provider or custom runtime can put
      // customer data inside an otherwise familiar template.
      assertEquals(
        summarize("openai request failed: invalid successful stream (customer account 123456789)"),
        [{ name: "RangeError", messageRedacted: true }],
      );
      assertEquals(summarize("Anthropic retained content exceeded 8192 items (customer secret)"), [
        { name: "RangeError", messageRedacted: true },
      ]);
      // Only the exact messages the Anthropic extension emits, with its constants.
      assertEquals(summarize("Anthropic partial_json exceeded 123456 deltas"), [
        { name: "RangeError", messageRedacted: true },
      ]);
      assertEquals(summarize("Tool input: my card number is <REDACTED> and my prompt says hello"), [
        { name: "RangeError", messageRedacted: true },
      ]);
      assertEquals(summarize("connect ECONNREFUSED internal-db.cluster.local:5432"), [
        { name: "RangeError", messageRedacted: true },
      ]);
    });
  });
});
