/** Build-time React renderer entrypoint for the extension-owned offline bundle. */

import * as React from "react";
import * as ReactDOM from "react-dom";
import { renderToReadableStream } from "react-dom/server";
import type {
  IsolatedSsrRenderer,
  IsolatedSsrRendererModule,
} from "veryfront/internal/extensions/rendering";

/** Must equal `WORKER_RENDER_REACT_DOM_KEY` in the framework's `worker-render-plugin.ts`. */
const REACT_DOM_KEY = Symbol.for("veryfront.isolated-ssr.react-dom.v1");
const reactDom: unknown = Object.freeze({ ...ReactDOM });

/**
 * Publish this renderer's `react-dom` in the worker realm. Project page modules
 * link to it, so a call such as `preload` reaches the render in progress. The
 * first publication stays; another value under the key would split `react-dom`.
 */
function publishReactDom(): void {
  const existing = Object.getOwnPropertyDescriptor(globalThis, REACT_DOM_KEY);
  if (existing === undefined) {
    // Neither writable nor configurable.
    Object.defineProperty(globalThis, REACT_DOM_KEY, { value: reactDom });
  } else if (existing.value !== reactDom || existing.writable || existing.configurable) {
    throw new Error("Isolated page rendering found a foreign react-dom in the worker");
  }
}

/** The brand of a thrown `notFound()` or `redirect()` (`src/data/helpers.ts`). */
const CONTROL_RESULT = Symbol.for("veryfront.dataControlResult");
/** Must equal `ISOLATED_CONTROL_PREFIX` in the framework's `isolated-control-result.ts`. */
const CONTROL_PREFIX = "<!--veryfront-control-result-->";

interface ControlResult {
  redirect?: unknown;
  headers?: unknown;
  cookies?: unknown;
}

/** The control result a render threw, on the error or on one it wraps. */
function findControlResult(thrown: unknown): ControlResult | undefined {
  const seen = new Set<unknown>();
  const pending = [thrown];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    if ((current as Record<symbol, unknown>)[CONTROL_RESULT] === true) return current;
    seen.add(current);
    const { cause, errors } = current as { cause?: unknown; errors?: unknown };
    pending.push(cause);
    if (Array.isArray(errors)) pending.push(...errors);
  }
  return undefined;
}

/** JSON would turn a `Headers` or `Date` into something the host accepts. */
function assertPlainData(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("The headers and cookies of a control result must be plain data");
  }
  for (const entry of Object.values(value)) assertPlainData(entry);
}

/**
 * Render, and answer a thrown `notFound()` or `redirect()` as output. Its brand
 * is a symbol, which a message to the host drops, so an error cannot carry it.
 * React escapes text and never starts its output with this prefix.
 */
async function renderPage(
  element: React.ReactNode,
  options?: Parameters<typeof renderToReadableStream>[1],
): Promise<ReadableStream<Uint8Array>> {
  // React logs what a component throws. A control result is an answer, not an
  // error, and carries the response's cookies.
  const onError: NonNullable<typeof options>["onError"] = (error, info) => {
    if (findControlResult(error) !== undefined) return;
    if (options?.onError) return options.onError(error, info);
    console.error(error);
  };
  try {
    return await renderToReadableStream(element, { ...options, onError });
  } catch (error) {
    const result = findControlResult(error);
    if (result === undefined) throw error;
    const { redirect, headers, cookies } = result;
    assertPlainData([headers, cookies]);
    const body = new TextEncoder().encode(
      CONTROL_PREFIX + JSON.stringify({ redirect, headers, cookies }),
    );
    return new ReadableStream({
      start(controller) {
        controller.enqueue(body);
        controller.close();
      },
    });
  }
}

/** Construct a worker-realm renderer. */
export const createIsolatedSsrRenderer: IsolatedSsrRendererModule["createIsolatedSsrRenderer"] =
  (): IsolatedSsrRenderer => {
    publishReactDom();
    return Object.freeze({
      createElement: React.createElement as IsolatedSsrRenderer["createElement"],
      renderToReadableStream: renderPage as IsolatedSsrRenderer["renderToReadableStream"],
      // Project page modules prepared for this worker link their React
      // imports to this exact instance, so hooks dispatch to the renderer.
      // A frozen copy of plain data properties: the bundled namespace
      // exposes React's exports through getters.
      react: Object.freeze({ ...React }),
    });
  };
