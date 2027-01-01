/**
 * Render one project component, such as a custom 404 or error page, to markup
 * in the project's own worker (`WORKER_ISOLATION_SSR`).
 *
 * The component is built from source and never imported in the host realm. It
 * renders without layouts or providers, as the host renders these pages. As
 * on the host, the document of such a page carries no imported stylesheets.
 *
 * @module rendering/isolated-component-render
 */

import type { VeryfrontConfig } from "#veryfront/config";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { resolveDataWorkerAdmission } from "#veryfront/data/server-data-fetcher.ts";
import { prepareComponentModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { ISOLATED_ERROR_KEY } from "#veryfront/routing/api/module-loader/isolated-page-entry.ts";
import type { IsolatedPageRenderContext } from "#veryfront/security/sandbox/worker-types.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import type { DependencyPinningSnapshot } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import { throwIfAborted } from "#veryfront/utils/abort.ts";
import { loadProjectReact, unsupportedDependencySnapshot } from "./isolated-dependencies.ts";
import {
  ensureIsolatedSsrRendererProvider,
  isolatedRenderUnsupported,
  type RenderBudget,
  renderPreparedModuleInWorker,
  unsupportedImportRefusal,
} from "./isolated-worker-render.ts";

export interface IsolatedComponentRenderInput {
  modulePath: string;
  /** Pin a snippet to the MDX used for its hydration module. */
  expectedSource?: string;
  /** Plain data; an error goes in `error`. */
  props: Record<string, unknown>;
  /** Reaches the component as `err`, with its name and message only. */
  error?: Error;
  projectDir: string;
  adapter: RuntimeAdapter;
  config: VeryfrontConfig | undefined;
  /** Names the project in the worker pool. */
  workerScope: string;
  sourceGeneration: string;
  dependencySnapshot: DependencyPinningSnapshot;
  budget: RenderBudget;
  nonce?: string;
  signal?: AbortSignal;
}

/** What `useRouter` and `usePageContext` return without a provider. */
function contextWithoutProviders(nonce: string | undefined): IsolatedPageRenderContext {
  const location = { path: "/", params: {}, query: {} };
  return {
    router: { ...location, domain: "", pathname: "/", isPreview: false },
    pageContext: {
      ...location,
      slug: "/",
      frontmatter: {},
      data: {},
      headings: [],
      mdxHeadings: [],
    },
    ...(nonce ? { nonce } : {}),
  };
}

/** Rejects when the component cannot be built, or fails or times out rendering. */
export function renderIsolatedComponent(input: IsolatedComponentRenderInput): Promise<string> {
  return withSpan("render.isolated_component", async () => {
    const { budget, error, modulePath, projectDir, signal, workerScope } = input;
    const unsupported = await unsupportedDependencySnapshot(input.dependencySnapshot);
    if (unsupported !== undefined) throw isolatedRenderUnsupported(unsupported);
    throwIfAborted(signal);
    await budget.within(ensureIsolatedSsrRendererProvider());
    const renderer = await loadProjectReact(input.dependencySnapshot, budget.within);

    let module: Awaited<ReturnType<typeof prepareComponentModule>>;
    try {
      module = await budget.within(
        prepareComponentModule({
          projectDir,
          modulePath,
          expectedSource: input.expectedSource,
          adapter: input.adapter,
          config: input.config,
          dependencies: input.dependencySnapshot.dependencies,
          reactVersion: renderer?.version,
        }),
      );
    } catch (buildError) {
      throw unsupportedImportRefusal(buildError) ?? buildError;
    }
    throwIfAborted(signal);

    const admission = await budget.within(resolveDataWorkerAdmission({
      modulePath,
      projectDir,
      workerScope,
      sourceGeneration: input.sourceGeneration,
    }, "ssr"));
    throwIfAborted(signal);

    const { html } = await renderPreparedModuleInWorker({
      admission,
      budget,
      projectDir,
      workerScope,
      modulePath,
      module,
      props: {
        ...input.props,
        ...(error ? { [ISOLATED_ERROR_KEY]: { name: error.name, message: error.message } } : {}),
      },
      render: contextWithoutProviders(input.nonce),
      signal,
      renderer,
    });
    return html;
  }, { "render.isolated": true });
}
