/**
 * The server setting that merges a document a layout renders into the
 * framework's document. It changes the HTML of a render, so the render cache
 * prefix carries it (see `buildRenderCachePrefix`).
 *
 * @module rendering/layout-documents-setting
 */

import { getHostEnv } from "#veryfront/platform/compat/process.ts";

/** Server setting: merge a document that a layout renders into the framework's document. */
export const LAYOUT_DOCUMENTS_ENV = "VERYFRONT_LAYOUT_DOCUMENTS";

/** Whether this server merges layout documents. Read on every call, like the render itself. */
export function isLayoutDocumentsEnabled(): boolean {
  return getHostEnv(LAYOUT_DOCUMENTS_ENV) === "1";
}
