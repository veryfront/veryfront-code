/**
 * Routing Client
 *
 * @module routing/client
 */

export {
  applyHeadDirectives,
  documentRequiresFullNavigation,
  executeScripts,
  extractPageDataFromScript,
  findAnchorElement,
  isInternalLink,
  manageFocus,
  parsePageDataFromHTML,
  snapshotClientRouteHead,
  updateMetaTags,
} from "./dom-utils.ts";

export { NavigationHandlers } from "./navigation-handlers.ts";
export type { NavigationCallbacks } from "./navigation-handlers.ts";

export { PageLoader } from "./page-loader.ts";
export type {
  ComponentMap,
  FrontmatterData,
  LayoutInfo,
  PageData,
  RouteData,
  SpaPageData,
} from "./page-loader.ts";

export { PageTransition } from "./page-transition.ts";

export { ViewportPrefetch } from "./viewport-prefetch.ts";
