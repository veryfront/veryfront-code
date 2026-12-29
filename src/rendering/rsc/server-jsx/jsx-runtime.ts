import * as React from "react";
import { jsx as reactJsx, jsxs as reactJsxs } from "react/jsx-runtime";
import {
  getServerRenderContext,
  type ServerRenderContextValue,
  useServerRenderContext,
} from "#veryfront/react/server-render-context.ts";
import {
  isJsonBoundaryValue,
  isSafeSerializedPropName,
  stringifyProps,
} from "../serializable-props.ts";
import {
  CLIENT_BOUNDARY_FRAGMENT_REF,
  encodeClientBoundaryChildren,
} from "../client-boundary-payload.ts";
import type { RSCNode } from "../types.ts";
import { rscLogger } from "../../client/browser-logger.ts";

export { Fragment } from "react/jsx-runtime";

type ElementType = React.ReactElement["type"];
type ComponentType = Exclude<ElementType, string>;

// Transformed page graphs and the host renderer load distinct runtime copies.
// Keep their component registrations shared, with references keyed by scope.
const REFERENCES = Symbol.for("veryfront.server-boundary.references");
const registry = globalThis as typeof globalThis & {
  [REFERENCES]?: WeakMap<object, Map<string, string>>;
};
const references = registry[REFERENCES] ??= new WeakMap<object, Map<string, string>>();
const wrappers = new WeakMap<object, React.ComponentType<Record<string, unknown>>>();
const wrappedComponents = new WeakMap<object, ElementType>();
// Page modules can load their own copy of this runtime, so the authored type
// also travels on the wrapper under a shared symbol.
const AUTHORED_TYPE = Symbol.for("veryfront.server-boundary.authored-type");

function markWrapper(
  wrapper: React.ComponentType<Record<string, unknown>>,
  type: ElementType,
): void {
  wrappedComponents.set(wrapper, type);
  Object.defineProperty(wrapper, AUTHORED_TYPE, { value: type });
}
const restrictedHosts = new Set([
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "colgroup",
  "select",
  "optgroup",
  "ul",
  "ol",
  "dl",
  "svg",
  "math",
]);
const hostWrappers = new Map<string, React.ComponentType<Record<string, unknown>>>();

function isComponent(value: unknown): value is ComponentType {
  if (typeof value === "function") return true;
  if (typeof value !== "object" || !value) return false;
  const type = (value as { $$typeof?: symbol }).$$typeof;
  return type === Symbol.for("react.memo") || type === Symbol.for("react.forward_ref") ||
    type === Symbol.for("react.lazy");
}

export function registerClientComponent(value: unknown, reference: string, scope: string): void {
  if (!isComponent(value)) return;
  const scoped = references.get(value) ?? new Map<string, string>();
  if (!scoped.has(scope)) scoped.set(scope, reference);
  references.set(value, scoped);
}

// Forwarded bindings can still be in the temporal dead zone when a barrel
// evaluates. Resolve them at JSX use, after the importing graph initializes.
const pendingReExports = new Set<() => void>();

export function deferClientReExports(register: () => void): void {
  pendingReExports.add(register);
}

function registerPendingReExports(): void {
  for (const register of pendingReExports) {
    try {
      register();
      pendingReExports.delete(register);
    } catch (error) {
      // Top-level JSX in a cycle can run before another binding initializes.
      if (!(error instanceof ReferenceError)) throw error;
    }
  }
}

/** Register only unambiguous runtime names of export-star declarations. */
export function registerClientStarExports(
  namespaces: Record<string, unknown>[],
  explicitNames: string[],
  moduleUrl: string,
  scope: string,
) {
  const explicit = new Set(["default", ...explicitNames]);
  const values = new Map<string, unknown>();
  const ambiguous = new Set<string>();
  for (const namespace of namespaces) {
    for (const [name, value] of Object.entries(namespace)) {
      if (explicit.has(name)) continue;
      if (values.has(name) && values.get(name) !== value) ambiguous.add(name);
      values.set(name, value);
    }
  }
  for (const [name, value] of values) {
    if (!ambiguous.has(name)) registerClientComponent(value, `${moduleUrl}#${name}`, scope);
  }
}

function originalType(type: ElementType): ElementType {
  return isComponent(type) ? wrappedComponents.get(type) ?? type : type;
}

/** Returns the authored type of an element built by this runtime. The wrappers
 * read React context, so a caller that invokes components outside a React
 * render (the RSC tree processor) must unwrap them first. */
export function unwrapServerBoundaryType(type: ElementType): ElementType {
  if (typeof type !== "function") return type;
  const wrapper = type as typeof type & { [AUTHORED_TYPE]?: ElementType };
  return wrapper[AUTHORED_TYPE] ?? type;
}

export function clientReference(type: ComponentType, scope: string): string | undefined {
  const original = unwrapServerBoundaryType(type);
  return references.get(isComponent(original) ? original : type)?.get(scope);
}

function strictProps(
  props: Record<string, unknown>,
  reference: string,
  host = false,
): Record<string, unknown> | null {
  const serialized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (key === "children") continue;
    // Host props become HTML attributes, so event-handler names stay blocked.
    // Component props are JSON data: names such as `online` are valid.
    const safeName = host ? isSafeSerializedPropName(key) : key !== "__proto__";
    if (!safeName || !isJsonBoundaryValue(value)) {
      rscLogger.warn(`Cannot hydrate ${reference}: unsupported prop ${key}. Keeping server HTML.`);
      return null;
    }
    serialized[key] = value;
  }
  return serialized;
}

/** The browser spreads materialized children, so only an array of two or more
 * plain entries keeps its authored shape. */
function preservesChildrenShape(value: unknown): boolean {
  if (!Array.isArray(value)) return true;
  return value.length > 1 &&
    value.every((child) => !Array.isArray(child) && child != null && typeof child !== "boolean");
}

function propChildrenPayload(value: unknown, scope: string, depth = 0): RSCNode[] | null {
  return preservesChildrenShape(value) ? childrenPayload(value, scope, depth) : null;
}

function childrenPayload(value: unknown, scope: string, depth = 0): RSCNode[] | null {
  if (depth > 100) return null;
  if (value == null || typeof value === "boolean") return [];
  if (typeof value === "string") return [{ type: "html", text: value }];
  if (typeof value === "number") {
    return [{ type: "html", text: String(value), ...(Number.isFinite(value) ? { value } : {}) }];
  }
  if (Array.isArray(value)) {
    const nodes = value.map((child) => childrenPayload(child, scope, depth + 1));
    return nodes.some((node) => node === null) ? null : nodes.flat() as RSCNode[];
  }
  if (!React.isValidElement<Record<string, unknown>>(value)) return null;
  return elementPayload(value, scope, depth);
}

function elementPayload(
  value: React.ReactElement<Record<string, unknown>>,
  scope: string,
  depth: number,
): RSCNode[] | null {
  const { props } = value;
  const type = originalType(value.type);
  const children = propChildrenPayload(props.children, scope, depth + 1);
  if (!children) return null;
  const key = value.key == null ? {} : { key: value.key };
  if (type === React.Fragment) return [{ type: "fragment", props: key, children }];
  if (typeof type === "string") {
    const serialized = strictProps(props, type, true);
    if (serialized) {
      return [{ type: "server", component: type, props: { ...serialized, ...key }, children }];
    }
  }
  if (isComponent(type)) {
    const reference = clientReference(type, scope);
    if (reference) {
      const serialized = strictProps(props, reference);
      if (serialized) {
        return [{
          type: "client",
          component: reference,
          props: { ...serialized, ...key },
          children,
        }];
      }
    }
  }
  return null;
}

/** A client component must see its authored child types, including compound components. */
function restoreChildren(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (typeof value !== "object" || !value || ancestors.has(value)) return value;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const restored = value.map((child) => restoreChildren(child, ancestors));
      return restored.every((child, index) => child === value[index]) ? value : restored;
    }
    if (!React.isValidElement<Record<string, unknown>>(value)) return value;
    const type = originalType(value.type);
    const props = restoreProps(value.props, ancestors);
    if (type === value.type && props === value.props) return value;
    return React.createElement(type, { ...props, key: value.key });
  } finally {
    ancestors.delete(value);
  }
}

function restoreProps(
  props: Record<string, unknown>,
  ancestors = new WeakSet<object>(),
): Record<string, unknown> {
  let restored = props;
  for (const [key, value] of Object.entries(props)) {
    const child = restoreChildren(value, ancestors);
    if (child === value) continue;
    if (restored === props) restored = { ...props };
    restored[key] = child;
  }
  return restored;
}

function withoutBoundaries(
  context: ServerRenderContextValue,
  element: React.ReactNode,
  reason?: string,
) {
  const provider = getServerRenderContext() as React.Context<ServerRenderContextValue>;
  return React.createElement(provider.Provider, {
    value: {
      ...context,
      clientBoundaryScope: reason ? context.clientBoundaryScope : undefined,
      clientBoundaryBlockedReason: reason,
    },
  }, element);
}

function boundaryAttributes(type: ElementType, props: Record<string, unknown>, scope: string) {
  if (!isComponent(type)) return null;
  const reference = clientReference(type, scope);
  if (!reference) return null;
  const serialized = strictProps(props, reference);
  const children = propChildrenPayload(props.children, scope);
  if (!serialized || !children) {
    if (!children) {
      rscLogger.warn(`Cannot hydrate ${reference}: unsupported children. Keeping server HTML.`);
    }
    return null;
  }
  return {
    "data-client-ref": reference,
    "data-rsc-props": stringifyProps(serialized),
    ...(children.length ? { "data-rsc-children": encodeClientBoundaryChildren(children) } : {}),
  };
}

function boundaryType(type: ElementType): ElementType {
  if (!isComponent(type)) return type;
  if (pendingReExports.size) registerPendingReExports();
  if (!references.has(type)) return type;
  const existing = wrappers.get(type);
  if (existing) return existing;
  const component = type;
  function ClientBoundary(props: Record<string, unknown>) {
    const context = useServerRenderContext();
    const element = React.createElement(component, restoreProps(props));
    if (!context?.clientBoundaryScope || !clientReference(component, context.clientBoundaryScope)) {
      return element;
    }
    if (context.clientBoundaryBlockedReason) {
      rscLogger.warn(
        `Cannot hydrate ${
          clientReference(component, context.clientBoundaryScope)
        }: ${context.clientBoundaryBlockedReason}. Keeping server HTML.`,
      );
      return withoutBoundaries(context, element);
    }
    const attributes = boundaryAttributes(component, props, context.clientBoundaryScope);
    // The client component is responsible for its descendants, even when it
    // cannot hydrate. Independent roots would lose its context and child identity.
    const content = withoutBoundaries(context, element);
    if (!attributes) return content;
    return React.createElement("veryfront-client-boundary", {
      ...attributes,
      style: { display: "contents" },
    }, content);
  }
  wrappers.set(type, ClientBoundary);
  markWrapper(ClientBoundary, type);
  return ClientBoundary;
}

function containsClientNode(nodes: RSCNode[]): boolean {
  return nodes.some((node) => node.type === "client" || containsClientNode(node.children ?? []));
}

/** Restricted content models cannot contain an extra wrapper element. Use the
 * authored host as the root when its children can be reproduced in the browser. */
function restrictedHostType(tag: string): ElementType {
  const existing = hostWrappers.get(tag);
  if (existing) return existing;
  function RestrictedHost(props: Record<string, unknown>) {
    const context = useServerRenderContext();
    const child = props.children;
    const scope = context?.clientBoundaryScope;
    if (!scope || context.clientBoundaryBlockedReason) return React.createElement(tag, props);
    // A fragment root would replace the options without mounting the select
    // that owns their selection, including options inside an optgroup.
    if (tag === "select" || tag === "optgroup") {
      return React.createElement(tag, props, withoutBoundaries(context, child as React.ReactNode));
    }
    const nodes = childrenPayload(child, scope);
    if (nodes && containsClientNode(nodes)) {
      return React.createElement(tag, {
        ...props,
        "data-client-ref": CLIENT_BOUNDARY_FRAGMENT_REF,
        "data-rsc-children": encodeClientBoundaryChildren(nodes),
      }, withoutBoundaries(context, restoreChildren(child) as React.ReactNode));
    }
    // Structural host children (for example tbody within table) can have their
    // own roots. Only suppress wrappers for direct component children.
    const directChildren = React.Children.toArray(child as React.ReactNode);
    if (
      directChildren.some((node) =>
        React.isValidElement(node) &&
        typeof originalType(node.type) !== "string"
      )
    ) {
      return React.createElement(
        tag,
        props,
        withoutBoundaries(
          context,
          child as React.ReactNode,
          `unsupported children inside <${tag}>`,
        ),
      );
    }
    return React.createElement(tag, props);
  }
  hostWrappers.set(tag, RestrictedHost);
  markWrapper(RestrictedHost, tag);
  return RestrictedHost;
}

function containsComponent(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsComponent);
  if (!React.isValidElement<Record<string, unknown>>(value)) return false;
  if (value.type === React.Fragment) return containsComponent(value.props.children);
  return typeof originalType(value.type) !== "string";
}

const providerWrappers = new WeakMap<object, React.ComponentType<Record<string, unknown>>>();
function contextProviderType(type: ElementType): ElementType {
  if (typeof type !== "object" || !type) return type;
  const contextType = type as { $$typeof?: symbol; Provider?: unknown };
  const kind = contextType.$$typeof;
  // React 18 consumers also have the context symbol. Only React 19 exposes
  // the context object itself as a provider.
  const isContextProvider = kind === Symbol.for("react.context") && contextType.Provider === type;
  if (kind !== Symbol.for("react.provider") && !isContextProvider) return type;
  const existing = providerWrappers.get(type);
  if (existing) return existing;
  function ServerProvider(props: Record<string, unknown>) {
    const context = useServerRenderContext();
    if (!context?.clientBoundaryScope || context.clientBoundaryBlockedReason) {
      return React.createElement(type, props);
    }
    // A server-owned context provider is not present in the browser root.
    return React.createElement(
      type,
      props,
      withoutBoundaries(
        context,
        props.children as React.ReactNode,
        "server-owned context provider",
      ),
    );
  }
  providerWrappers.set(type, ServerProvider);
  markWrapper(ServerProvider, type);
  return ServerProvider;
}

function runtimeType(type: ElementType, props: Record<string, unknown>): ElementType {
  if (typeof type === "string" && restrictedHosts.has(type) && containsComponent(props.children)) {
    return restrictedHostType(type);
  }
  return contextProviderType(boundaryType(type));
}

export function jsx(type: ElementType, props: Record<string, unknown>, key?: React.Key) {
  return reactJsx(runtimeType(type, props) as React.ElementType, props, key);
}

export function jsxs(type: ElementType, props: Record<string, unknown>, key?: React.Key) {
  return reactJsxs(runtimeType(type, props) as React.ElementType, props, key);
}

export function createBoundaryElement(
  type: ElementType,
  props: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) {
  const actualProps = props ?? {};
  const child = children.length === 1 ? children[0] : children;
  const resolvedProps = children.length ? { ...actualProps, children: child } : actualProps;
  return React.createElement(runtimeType(type, resolvedProps), props, ...children);
}
