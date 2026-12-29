import {
  _resetShimForTests,
  setGlobalActiveSpanAccessor,
} from "#veryfront/observability/tracing/api-shim.ts";

/** What operators received: console log calls and active-span events. */
export interface OperatorFailureCapture {
  logs: unknown[][];
  events: Array<{ name: string; attributes: unknown }>;
  /** The `error.code` attributes recorded on the active span, in order. */
  codes(): unknown[];
  restore(): void;
}

/** Capture logger output and active-span events until `restore()` is called. */
export function captureOperatorFailureCodes(): OperatorFailureCapture {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const logs: unknown[][] = [];
  const events: Array<{ name: string; attributes: unknown }> = [];
  const sink = (...args: unknown[]) => {
    logs.push(args);
  };
  console.log = sink;
  console.warn = sink;
  console.error = sink;
  const span = {
    addEvent: (name: string, attributes?: unknown) => events.push({ name, attributes }),
    setAttribute: () => {},
    isRecording: () => true,
  };
  setGlobalActiveSpanAccessor({
    getActiveSpan: () => span as never,
    getSpan: () => span as never,
  });
  return {
    logs,
    events,
    codes: () =>
      events.map((event) =>
        (event.attributes as Record<string, unknown> | undefined)?.["error.code"]
      ),
    restore() {
      Object.assign(console, original);
      _resetShimForTests();
    },
  };
}
