import * as React from "react";
import { serverLogger } from "#veryfront/utils";
import { renderToStringAdapter } from "#veryfront/react";
import { callComponentDirectly } from "#veryfront/react/direct-component-call.ts";
import type { ReactServerRuntime } from "#veryfront/react/compat/ssr-adapter/server-loader.ts";
import type { ClientComponentMeta, RSCNode } from "../types.ts";
import {
  getComponentId,
  isClientComponent,
  registerClientRef,
  type RSCComponent,
  type RSCComponentProps,
} from "./component-detector.ts";
import { escapeHtml, renderAttributes, treeToHTML } from "./html-generator.ts";
import { serializeProps } from "./prop-serializer.ts";
import { unwrapServerBoundaryType } from "../server-jsx/jsx-runtime.ts";

const logger = serverLogger.component("rsc");

/** Recursively renders a component tree to RSC nodes */
export async function renderTree<Props extends RSCComponentProps = RSCComponentProps>(
  Component: React.ComponentType<Props> | React.ReactElement | string | number | null | undefined,
  props: Props,
  clientManifest: Map<string, ClientComponentMeta>,
  clientRefs: Map<string, string>,
  reactVersion?: string,
  reactRuntime?: ReactServerRuntime,
): Promise<RSCNode> {
  const runtimeReact = reactRuntime?.react ?? React;
  if (Component == null || typeof Component === "string" || typeof Component === "number") {
    return { type: "html", html: Component == null ? "" : escapeHtml(String(Component)) };
  }

  if (runtimeReact.isValidElement(Component)) {
    return processElement(Component, clientManifest, clientRefs, reactVersion, reactRuntime);
  }

  if (typeof Component !== "function") {
    return { type: "html", html: escapeHtml(String(Component)) };
  }

  const rscComponent = Component as RSCComponent;

  if (isClientComponent(rscComponent, clientManifest)) {
    const componentId = getComponentId(rscComponent, clientManifest);
    registerClientRef(componentId, rscComponent, clientManifest, clientRefs);

    return {
      type: "client",
      component: componentId,
      props: serializeProps(props),
      children: await renderBoundaryChildren(
        props.children as React.ReactNode,
        clientManifest,
        clientRefs,
        reactVersion,
        reactRuntime,
      ),
    };
  }

  try {
    const element = Component.prototype?.render
      ? runtimeReact.createElement(Component as React.ComponentClass<Props>, props)
      : await callComponentDirectly(() => (Component as React.FC<Props>)(props));

    if (!element) return { type: "html", html: "" };
    if (runtimeReact.isValidElement(element)) {
      return processElement(element, clientManifest, clientRefs, reactVersion, reactRuntime);
    }

    return { type: "html", html: escapeHtml(String(element)) };
  } catch (error) {
    logger.error("Error rendering component:", error);
    throw error;
  }
}

/** Processes a React element into RSC node representation */
export async function processElement(
  element: React.ReactElement,
  clientManifest: Map<string, ClientComponentMeta>,
  clientRefs: Map<string, string>,
  reactVersion?: string,
  reactRuntime?: ReactServerRuntime,
): Promise<RSCNode> {
  const runtimeReact = reactRuntime?.react ?? React;
  const type = unwrapServerBoundaryType(element.type);
  if (type !== element.type) {
    // Render the authored element: the wrappers need a React render context.
    element = runtimeReact.createElement(type as React.ElementType, {
      ...(element.props as Record<string, unknown>),
      key: element.key ?? undefined,
    });
  }
  // Cast props for React 19 compatibility (props is unknown in R19 types)
  const props = element.props as Record<string, unknown>;

  if (type === runtimeReact.Fragment) {
    const children = await renderChildren(
      props.children as React.ReactNode,
      clientManifest,
      clientRefs,
      reactVersion,
      reactRuntime,
    );
    return { type: "fragment", children };
  }

  if (typeof type === "string") {
    const processedChildren = await renderChildren(
      props.children as React.ReactNode,
      clientManifest,
      clientRefs,
      reactVersion,
      reactRuntime,
    );

    if (processedChildren.every((child) => child.type === "html")) {
      const html = await renderToStringAdapter(element, { reactVersion, reactRuntime });
      return { type: "html", html };
    }

    const attrs = renderAttributes(props, type);
    const childrenHtml = await Promise.all(
      processedChildren.map((child) => treeToHTML(child, clientRefs, clientManifest)),
    );
    const html = `<${type}${attrs}>${childrenHtml.join("")}</${type}>`;

    return { type: "html", html };
  }

  if (typeof type === "function") {
    return renderTree(
      type as React.ComponentType<RSCComponentProps>,
      props,
      clientManifest,
      clientRefs,
      reactVersion,
      reactRuntime,
    );
  }

  const html = await renderToStringAdapter(element, { reactVersion, reactRuntime });
  return { type: "html", html };
}

export function renderChildren(
  children: React.ReactNode,
  clientManifest: Map<string, ClientComponentMeta>,
  clientRefs: Map<string, string>,
  reactVersion?: string,
  reactRuntime?: ReactServerRuntime,
): Promise<RSCNode[]> {
  const runtimeReact = reactRuntime?.react ?? React;
  if (!children) return Promise.resolve([]);

  return Promise.all(
    runtimeReact.Children.toArray(children).map((child) => {
      if (runtimeReact.isValidElement(child)) {
        return processElement(child, clientManifest, clientRefs, reactVersion, reactRuntime);
      }

      return Promise.resolve({ type: "html" as const, html: escapeHtml(String(child)) });
    }),
  );
}

async function renderBoundaryChildren(
  children: React.ReactNode,
  clientManifest: Map<string, ClientComponentMeta>,
  clientRefs: Map<string, string>,
  reactVersion?: string,
  reactRuntime?: ReactServerRuntime,
): Promise<RSCNode[]> {
  const runtimeReact = reactRuntime?.react ?? React;
  return await Promise.all(
    runtimeReact.Children.toArray(children).map((child) =>
      renderBoundaryChild(child, clientManifest, clientRefs, reactVersion, reactRuntime)
    ),
  );
}

async function renderBoundaryChild(
  child: React.ReactNode,
  clientManifest: Map<string, ClientComponentMeta>,
  clientRefs: Map<string, string>,
  reactVersion?: string,
  reactRuntime?: ReactServerRuntime,
): Promise<RSCNode> {
  const runtimeReact = reactRuntime?.react ?? React;
  if (typeof child === "string" || typeof child === "number") {
    return { type: "html", text: String(child) };
  }

  if (!runtimeReact.isValidElement(child)) {
    return { type: "fragment", children: [] };
  }

  const type = unwrapServerBoundaryType(child.type);
  const props = child.props as Record<string, unknown>;
  if (type === runtimeReact.Fragment) {
    return {
      type: "fragment",
      children: await renderBoundaryChildren(
        props.children as React.ReactNode,
        clientManifest,
        clientRefs,
        reactVersion,
        reactRuntime,
      ),
    };
  }

  if (typeof type === "string") {
    return {
      type: "server",
      component: type,
      props: serializeProps(props),
      children: await renderBoundaryChildren(
        props.children as React.ReactNode,
        clientManifest,
        clientRefs,
        reactVersion,
        reactRuntime,
      ),
    };
  }

  if (typeof type === "function") {
    const Component = type as RSCComponent;
    if (isClientComponent(Component, clientManifest)) {
      const componentId = getComponentId(Component, clientManifest);
      registerClientRef(componentId, Component, clientManifest, clientRefs);
      return {
        type: "client",
        component: componentId,
        props: serializeProps(props),
        children: await renderBoundaryChildren(
          props.children as React.ReactNode,
          clientManifest,
          clientRefs,
          reactVersion,
          reactRuntime,
        ),
      };
    }

    const rendered = await callComponentDirectly(() =>
      Component.prototype?.render
        ? new (Component as React.ComponentClass<RSCComponentProps>)(props).render()
        : (Component as React.FC<RSCComponentProps>)(props)
    );
    const renderedChildren = await renderBoundaryChildren(
      rendered,
      clientManifest,
      clientRefs,
      reactVersion,
      reactRuntime,
    );
    return renderedChildren.length === 1
      ? renderedChildren[0]!
      : { type: "fragment", children: renderedChildren };
  }

  const authoredChild = type === child.type ? child : runtimeReact.createElement(
    type as React.ElementType,
    { ...props, key: child.key ?? undefined },
  );
  const html = await renderToStringAdapter(authoredChild, { reactVersion, reactRuntime });
  return { type: "html", html };
}
