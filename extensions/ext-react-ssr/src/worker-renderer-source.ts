/** Build-time React renderer entrypoint for the extension-owned offline bundle. */

import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import type {
  IsolatedSsrRenderer,
  IsolatedSsrRendererModule,
} from "veryfront/internal/extensions/rendering";

/** Construct a worker-realm renderer with no host-global registration. */
export const createIsolatedSsrRenderer: IsolatedSsrRendererModule["createIsolatedSsrRenderer"] =
  (): IsolatedSsrRenderer =>
    Object.freeze({
      createElement: React.createElement as IsolatedSsrRenderer["createElement"],
      renderToReadableStream:
        renderToReadableStream as IsolatedSsrRenderer["renderToReadableStream"],
      // Project page modules prepared for this worker link their React
      // imports to this exact instance, so hooks dispatch to the renderer.
      // A frozen copy of plain data properties: the bundled namespace
      // exposes React's exports through getters.
      react: Object.freeze({ ...React }),
    });
