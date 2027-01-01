/** Contracts for extension-owned rendering implementations. */

export { createSSRRenderErrorState } from "#veryfront/react/compat/ssr-adapter/render-errors.ts";

export {
  createIsolatedSsrRendererProvider,
  type IsolatedSsrRenderer,
  type IsolatedSsrRendererModule,
  type IsolatedSsrRendererProvider,
  IsolatedSsrRendererProviderName,
  MAX_ISOLATED_SSR_RENDERER_READ_ROOTS,
  MAX_ISOLATED_SSR_RENDERER_URL_CHARACTERS,
  snapshotIsolatedSsrRendererProvider,
  validateIsolatedSsrRendererModuleUrl,
} from "./isolated-ssr-renderer.ts";

export { createReactSsrRendererFactory, type ReactSsrModules } from "./react-ssr-renderer.ts";
