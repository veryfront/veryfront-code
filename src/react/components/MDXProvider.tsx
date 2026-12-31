import React, { createContext, useContext, useMemo } from "react";
import { isDirectComponentCall } from "#veryfront/react/direct-component-call.ts";
import type { MDXComponents } from "#veryfront/types";

const MDX_CONTEXTS_SYMBOL = Symbol.for("veryfront.react.mdx-contexts");
const globalMdxContexts = globalThis as typeof globalThis & {
  [MDX_CONTEXTS_SYMBOL]?: WeakMap<typeof createContext, React.Context<MDXComponents>>;
};

// A layout and the MDX page inside it can load this module from different
// addresses, and must still share one context. Each React copy keeps its own,
// because React 18 and React 19 cannot render each other's providers.
function getMdxContext(): React.Context<MDXComponents> {
  const contexts = globalMdxContexts[MDX_CONTEXTS_SYMBOL] ??= new WeakMap();
  let context = contexts.get(createContext);
  if (!context) {
    context = createContext<MDXComponents>({});
    contexts.set(createContext, context);
  }
  return context;
}

const MDXContext = getMdxContext();

/** Props accepted by {@link MDXProvider}. */
export interface MDXProviderProps {
  /** Component overrides merged over the nearest parent provider. */
  components?: MDXComponents;
  /** Compiled MDX or other React content that consumes the component map. */
  children: React.ReactNode;
}

/**
 * Provide component overrides to compiled MDX.
 *
 * Nested providers inherit outer entries. When the same key appears more than
 * once, the nearest provider wins.
 */
export function MDXProvider({
  components,
  children,
}: MDXProviderProps): React.ReactNode {
  const mergedComponents = useMDXComponents(components);
  return <MDXContext.Provider value={mergedComponents}>{children}</MDXContext.Provider>;
}

/**
 * Return the memoized effective component map.
 *
 * Optional local entries override the current provider without mutating it.
 */
export function useMDXComponents(components?: MDXComponents): MDXComponents {
  // No provider can be around a component that React does not render.
  if (isDirectComponentCall()) return { ...components };
  const contextComponents = useContext(MDXContext);
  return useMemo(
    () => ({ ...contextComponents, ...(components ?? {}) }),
    [contextComponents, components],
  );
}
