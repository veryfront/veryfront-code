/** Build-time React renderer entrypoint for the extension-owned offline bundle. */

import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import type {
  IsolatedSsrRenderer,
  IsolatedSsrRendererModule,
} from "veryfront/internal/extensions/rendering";
import { createSSRRenderErrorState } from "veryfront/internal/extensions/rendering";

/** Construct a worker-realm renderer with no host-global registration. */
export const createIsolatedSsrRenderer: IsolatedSsrRendererModule["createIsolatedSsrRenderer"] =
  (): IsolatedSsrRenderer =>
    Object.freeze({
      createElement: React.createElement as IsolatedSsrRenderer["createElement"],
      async renderToReadableStream(
        element: unknown,
        options?: Parameters<IsolatedSsrRenderer["renderToReadableStream"]>[1],
      ) {
        const errors = createSSRRenderErrorState();
        const stream = await renderToReadableStream(element as React.ReactNode, {
          ...options,
          onError: errors.fail,
        });
        const guarded = errors.wrap(stream);
        try {
          errors.throwIfFailed();
        } catch (error) {
          await guarded.cancel(error).catch(() => {});
          throw error;
        }
        return guarded;
      },
      // Project page modules prepared for this worker link their React
      // imports to this exact instance, so hooks dispatch to the renderer.
      // A frozen copy of plain data properties: the bundled namespace
      // exposes React's exports through getters.
      react: Object.freeze({ ...React }),
    });
