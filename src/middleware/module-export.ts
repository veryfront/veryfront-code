/**
 * Reads the middleware a project's root middleware module exports.
 *
 * @module middleware/module-export
 */

import type { MiddlewareHandler } from "./core/types.ts";

/** Describe the shape of the default export that was rejected. */
function describeDefaultExport(exported: unknown): string {
  if (Array.isArray(exported)) {
    if (exported.length === 0) return `Found an empty default export array.`;
    const badIndex = exported.findIndex((value) => typeof value !== "function");
    if (badIndex >= 0) {
      return `Found a default export array with a non-function at index ${badIndex} ` +
        `(${typeof exported[badIndex]}).`;
    }
  }

  if (exported && typeof exported === "object") {
    const keys = Object.keys(exported as Record<string, unknown>);
    return keys.length > 0
      ? `Found a default export of type object with keys: ${keys.join(", ")}.`
      : `Found a default export of type object with no keys.`;
  }

  return `Found a default export of type ${typeof exported}.`;
}

/**
 * Explain what a root middleware file must export. When the module looks like it
 * was written for Next.js, say so, because that is overwhelmingly why this
 * fails. A bad root middleware takes down every route, so the message has
 * to be enough to fix the file without reading the source.
 */
function invalidMiddlewareExport(
  middlewareModule: unknown,
  sourceFile: string,
  exported: unknown,
): TypeError {
  const named = middlewareModule && typeof middlewareModule === "object"
    ? Object.keys(middlewareModule as Record<string, unknown>)
    : [];

  const looksLikeNext = named.includes("middleware") &&
    typeof (middlewareModule as { middleware?: unknown }).middleware === "function";

  const hasDefault = middlewareModule && typeof middlewareModule === "object" &&
    "default" in middlewareModule;

  let detail = `The module has no usable export.`;
  if (looksLikeNext) {
    detail = `Found a named "middleware" export, which is the Next.js convention. ` +
      `Veryfront expects a default export, and its middleware receives ` +
      `(c, next), where c is a context carrying c.request, not the Request itself.`;
  } else if (hasDefault) {
    detail = describeDefaultExport(exported);
  } else if (named.length > 0) {
    detail = `Found export(s): ${named.join(", ")}.`;
  }

  return new TypeError(
    `Invalid middleware export in ${sourceFile}. ${detail}\n` +
      `Expected a default export that is a middleware function, or a non-empty ` +
      `array of them:\n\n` +
      `  export default async function middleware(c, next) {\n` +
      `    const response = await next();\n` +
      `    return response;\n` +
      `  }\n\n` +
      `See docs/guides/middleware.md.`,
  );
}

/** The middleware a module exports. `strict` refuses a module without any. */
export function normalizeMiddlewareExport(
  middlewareModule: unknown,
  strict = false,
  sourceFile = "middleware.ts",
): MiddlewareHandler[] {
  const exported = middlewareModule && typeof middlewareModule === "object" &&
      "default" in middlewareModule
    ? (middlewareModule as { default?: unknown }).default
    : middlewareModule;

  if (Array.isArray(exported)) {
    if (
      strict && (exported.length === 0 || exported.some((value) => typeof value !== "function"))
    ) {
      throw invalidMiddlewareExport(middlewareModule, sourceFile, exported);
    }
    return exported.filter((middleware): middleware is MiddlewareHandler =>
      typeof middleware === "function"
    );
  }

  if (typeof exported === "function") {
    return [exported as MiddlewareHandler];
  }

  if (strict) {
    throw invalidMiddlewareExport(middlewareModule, sourceFile, exported);
  }

  return [];
}
