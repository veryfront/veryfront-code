/** Build-time React renderer entrypoint for the extension-owned offline bundle. */

import * as React from "react";
import * as ReactDOM from "react-dom";
import { renderToReadableStream } from "react-dom/server";
import type { IsolatedSsrRendererModule } from "veryfront/internal/extensions/rendering";
import { createReactSsrRendererFactory } from "veryfront/internal/extensions/rendering";

/** Construct a worker-realm renderer. */
export const createIsolatedSsrRenderer: IsolatedSsrRendererModule["createIsolatedSsrRenderer"] =
  createReactSsrRendererFactory({ react: React, reactDom: ReactDOM, renderToReadableStream });
