import { clientReference } from "../server-jsx/jsx-runtime.ts";
import type * as React from "react";
import type { ClientComponentMeta } from "../types.ts";

const manifestScopes = new WeakMap<Map<string, ClientComponentMeta>, string>();

export function setClientManifestScope(
  manifest: Map<string, ClientComponentMeta>,
  scope: string,
): void {
  manifestScopes.set(manifest, scope);
}

function registeredReference(
  Component: RSCComponent,
  manifest?: Map<string, ClientComponentMeta>,
): string | undefined {
  const scope = manifest && manifestScopes.get(manifest);
  return scope ? clientReference(Component, scope) : undefined;
}

export type RSCComponentProps = Record<string, unknown>;

export type RSCComponent = React.ComponentType<RSCComponentProps> & {
  __rsc_client?: boolean;
  __rsc_id?: string;
  __rsc_path?: string;
  displayName?: string;
  name?: string;
  $$typeof?: symbol;
};

export function isClientComponent(
  Component: RSCComponent,
  clientManifest: Map<string, ClientComponentMeta>,
): boolean {
  if (!Component) return false;

  if (
    Component.__rsc_client === true ||
    Component.$$typeof === Symbol.for("react.client.reference")
  ) {
    return true;
  }

  return !!registeredReference(Component, clientManifest) ||
    clientManifest.has(getComponentId(Component));
}

export function getComponentId(
  Component: RSCComponent,
  manifest?: Map<string, ClientComponentMeta>,
): string {
  return Component.__rsc_id ?? registeredReference(Component, manifest) ??
    (Component.displayName || Component.name || "Unknown");
}

export function registerClientRef(
  id: string,
  Component: RSCComponent,
  clientManifest: Map<string, ClientComponentMeta>,
  clientRefs: Map<string, string>,
): void {
  if (clientRefs.has(id)) return;

  const path = clientManifest.get(id)?.path ??
    Component.__rsc_path ??
    registeredReference(Component, clientManifest) ??
    `/_veryfront/client/${id}.js`;

  clientRefs.set(id, path);
}
