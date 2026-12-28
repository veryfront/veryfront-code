import * as React from "react";
import { jsx as reactJsx, jsxs as reactJsxs } from "react/jsx-runtime";
import {
  getServerRenderContext,
  useServerRenderContext,
} from "#veryfront/react/server-render-context.ts";
import { serializeProps, stringifyProps } from "../serializable-props.ts";
import { encodeClientBoundaryChildren } from "../client-boundary-payload.ts";
import type { RSCNode } from "../types.ts";

export { Fragment } from "react/jsx-runtime";

const references = new WeakMap<object, Map<string, string>>();
const wrappers = new WeakMap<object, React.ComponentType<Record<string, unknown>>>();
const wrappedComponents = new WeakMap<object, object>();

function isComponent(value: unknown): value is React.ElementType & object {
  if (typeof value === "function") return true;
  if (typeof value !== "object" || !value) return false;
  const type = (value as { $$typeof?: symbol }).$$typeof;
  return type === Symbol.for("react.memo") || type === Symbol.for("react.forward_ref");
}

export function registerClientComponent(value: unknown, reference: string, scope: string): void {
  if (!isComponent(value)) return;
  const scoped = references.get(value) ?? new Map<string, string>();
  if (!scoped.has(scope)) scoped.set(scope, reference);
  references.set(value, scoped);
}

function clientReference(type: object, scope: string): string | undefined {
  return references.get(wrappedComponents.get(type) ?? type)?.get(scope);
}

function childrenPayload(value: unknown, scope: string): RSCNode[] | null {
  if (value == null || typeof value === "boolean") return [];
  if (typeof value === "string" || typeof value === "number") {
    return [{ type: "html", text: String(value) }];
  }
  if (Array.isArray(value)) {
    const nodes = value.map((child) => childrenPayload(child, scope));
    return nodes.some((node) => node === null) ? null : nodes.flat() as RSCNode[];
  }
  if (!React.isValidElement<Record<string, unknown>>(value)) return null;
  const { type, props } = value;
  const children = childrenPayload(props.children, scope);
  if (!children) return null;
  if (type === React.Fragment) return [{ type: "fragment", children }];
  if (typeof type === "string") {
    return [{ type: "server", component: type, props: serializeProps(props), children }];
  }
  if (isComponent(type)) {
    const reference = clientReference(type, scope);
    if (reference) {
      return [{ type: "client", component: reference, props: serializeProps(props), children }];
    }
  }
  return null;
}

function boundaryType(type: React.ElementType): React.ElementType {
  if (!isComponent(type)) return type;
  if (!references.has(type)) return type;
  const existing = wrappers.get(type);
  if (existing) return existing;
  const component = type;
  function ClientBoundary(props: Record<string, unknown>) {
    const context = useServerRenderContext();
    const element = React.createElement(component, props);
    const scope = context?.clientBoundaryScope;
    if (!scope) return element;
    const reference = clientReference(component, scope);
    if (!reference) return element;
    const children = childrenPayload(props.children, scope);
    if (!children) return element;
    const serialized = stringifyProps(serializeProps(props));
    // Nested client components are rendered by the outer boundary's browser
    // component. Do not mount an independent root inside that React tree.
    const provider = getServerRenderContext() as React.Context<typeof context>;
    return React.createElement(
      "div",
      {
        "data-client-ref": reference,
        "data-rsc-props": serialized,
        ...(children.length ? { "data-rsc-children": encodeClientBoundaryChildren(children) } : {}),
        style: { display: "contents" },
      },
      React.createElement(
        provider.Provider,
        { value: { ...context, clientBoundaryScope: undefined } },
        element,
      ),
    );
  }
  wrappers.set(type, ClientBoundary);
  wrappedComponents.set(ClientBoundary, type);
  return ClientBoundary;
}

export function jsx(type: React.ElementType, props: Record<string, unknown>, key?: React.Key) {
  return reactJsx(boundaryType(type), props, key);
}

export function jsxs(type: React.ElementType, props: Record<string, unknown>, key?: React.Key) {
  return reactJsxs(boundaryType(type), props, key);
}
