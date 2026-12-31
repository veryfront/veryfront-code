import React, { createContext, useContext, useMemo } from "react";
import { isDirectComponentCall } from "#veryfront/react/direct-component-call.ts";
import type { MDXComponents } from "#veryfront/types";

const MDX_CONTEXT_KEY = Symbol.for("veryfront.react.mdx-contexts");
const contextRegistry = globalThis as typeof globalThis & {
  [MDX_CONTEXT_KEY]?: WeakMap<typeof createContext, React.Context<MDXComponents>>;
};

// A layout and a page can load separate module copies. Their createContext
// functions match only when they use the same React runtime.
export function getMDXContext(factory: typeof createContext): React.Context<MDXComponents> {
  const contexts = contextRegistry[MDX_CONTEXT_KEY] ??= new WeakMap();
  let context = contexts.get(factory);
  if (!context) {
    context = factory<MDXComponents>({});
    contexts.set(factory, context);
  }
  return context;
}

const MDXContext = getMDXContext(createContext);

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
  // The RSC walker invokes components without a React dispatcher or parent context.
  if (isDirectComponentCall()) return { ...components };
  const contextComponents = useContext(MDXContext);
  return useMemo(
    () => ({ ...contextComponents, ...(components ?? {}) }),
    [contextComponents, components],
  );
}
