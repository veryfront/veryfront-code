import type * as React from "react";
import { createError, toError } from "#veryfront/errors";

/**
 * Picks the component a page or layout module exports: its `default`, else
 * its first renderable named export.
 *
 * The function is self-contained (no outer references but
 * `classifyComponentExport`, no nested functions)
 * because isolated rendering embeds its source in the render entry that runs
 * in the project worker, so a page selects its component there exactly as it
 * does on the host. Keep it that way.
 *
 * Renderable means a function, a React component-type object, or one of
 * React's bare-symbol built-ins:
 * - Component objects are matched by an allowlist of `$$typeof` tags.
 *   `Symbol.for("react.*")` is a public namespace, not proof that an object is
 *   a renderable type: React also uses it for rendered nodes and internal
 *   markers, and applications can mint arbitrary entries. The structural
 *   `getModuleId` branch matches react-is's contract for Flight references
 *   without a tag. React 18 exposes Provider as a distinct type; React 19
 *   renders Context directly and exposes Consumer separately, so both stay.
 * - The bare symbols were verified against `react@19.2.4` and cross-checked
 *   with `react-is`, whose `isValidElementType` accepts Fragment, Suspense,
 *   SuspenseList, StrictMode and Profiler standing alone. `Activity` is
 *   included because React exports it as a component. Every other `react.*`
 *   symbol is a marker React rejects if it reaches the renderer.
 *
 * The `__esModule` marker is skipped explicitly: transpilers place that
 * boolean first in the namespace they emit for a module with only named
 * exports, so taking the first key blindly yielded `true`.
 *
 * Declaration order decides between functions and tagged objects: a module
 * exporting `{ Page: memo(...), loader() {} }` resolves to `Page`. An untagged
 * object is kept only as a last resort, so a module exporting `metadata`
 * alongside its component resolves to the component while a component shape
 * this function does not recognise is still tolerated.
 *
 * Named exports arrive as `[name, read]` pairs and are read one at a time:
 * one can throw (a binding of a circular import not initialised yet) while a
 * usable component sits further along, and none is read past the component.
 * The worker build refuses a computed member read (`module[key]`), so this
 * function never makes one; the caller supplies the reads.
 */
export function selectComponentExport(
  preferred: unknown,
  namedExports: Iterable<readonly [string, () => unknown]>,
): unknown {
  if (preferred !== undefined && preferred !== null) return preferred;

  let untaggedObject: unknown;
  for (const [key, read] of namedExports) {
    if (key === "default" || key === "__esModule") continue;

    let value: unknown;
    try {
      value = read();
    } catch {
      /* expected: an export can throw on access, such as a circular import */
      continue;
    }

    const kind = classifyComponentExport(value);
    if (kind === "component") return value;
    if (kind === "untagged" && untaggedObject === undefined) untaggedObject = value;
  }

  return untaggedObject;
}

/**
 * Whether an export is a component, an untagged object (a last resort), or
 * neither. Self-contained for the same reason as `selectComponentExport`,
 * whose source embeds it.
 */
export function classifyComponentExport(value: unknown): "component" | "untagged" | "other" {
  if (typeof value === "function") return "component";
  if (typeof value === "symbol") {
    const builtinTypes = [
      Symbol.for("react.fragment"),
      Symbol.for("react.suspense"),
      Symbol.for("react.suspense_list"),
      Symbol.for("react.strict_mode"),
      Symbol.for("react.profiler"),
      Symbol.for("react.activity"),
    ];
    return builtinTypes.includes(value) ? "component" : "other";
  }
  if (!value || typeof value !== "object") return "other";

  const componentTags = [
    Symbol.for("react.memo"),
    Symbol.for("react.forward_ref"),
    Symbol.for("react.lazy"),
    Symbol.for("react.context"),
    Symbol.for("react.provider"),
    Symbol.for("react.consumer"),
    Symbol.for("react.module.reference"),
    Symbol.for("react.client.reference"),
  ];
  const tag = (value as { $$typeof?: unknown }).$$typeof;
  if (typeof tag === "symbol" && componentTags.includes(tag)) return "component";
  if ((value as { getModuleId?: unknown }).getModuleId !== undefined) return "component";
  return typeof tag === "symbol" ? "other" : "untagged";
}

/** Each export of `moduleObj` with a read that happens only when called. */
function* lazyNamedExports(
  moduleObj: Record<string, unknown>,
): Generator<readonly [string, () => unknown]> {
  for (const key of Object.keys(moduleObj)) yield [key, () => moduleObj[key]];
}

export function extractComponent(
  mod: unknown,
  filePath: string,
): React.ComponentType<Record<string, unknown>> {
  if (!mod || typeof mod !== "object") {
    throw toError(
      createError({
        type: "build",
        message: `No component exported from ${filePath}`,
        context: { file: filePath, phase: "transform" },
      }),
    );
  }

  const moduleObj = mod as Record<string, unknown>;
  const component = selectComponentExport(moduleObj.default, lazyNamedExports(moduleObj));

  if (!component) {
    throw toError(
      createError({
        type: "build",
        message: `No component exported from ${filePath}`,
        context: { file: filePath, phase: "transform" },
      }),
    );
  }

  return component as React.ComponentType<Record<string, unknown>>;
}
