/**
 * The server setting that lets a page list only its own browser files. It changes
 * the HTML and the page data, so their cache keys carry it.
 *
 * @module release-assets/page-file-lists-setting
 */

import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import type { PageFileManifest } from "./client-module-map.ts";

/** Server setting: project ids, separated by commas, or `*` for every project. */
export const PAGE_FILE_LISTS_ENV = "VERYFRONT_PAGE_FILE_LISTS";

/**
 * The part of a cache key that tells these lists apart. A page that names no file by its
 * hash loads other addresses, so it never stands in for one that does.
 */
export function getPageFileListVariant(
  projectId: string | null | undefined,
  manifest?: PageFileManifest | null,
): string {
  if (!isPageFileListsEnabled(projectId)) return "";
  if (!manifest?.links) return "pf0";
  return manifest.isPartial ? "pf1" : "pf";
}

/** Whether pages of this project list only their own files. Read on every call. */
export function isPageFileListsEnabled(projectId: string | null | undefined): boolean {
  const setting = getHostEnv(PAGE_FILE_LISTS_ENV);
  if (!setting) return false;
  const projects = setting.split(",").map((project) => project.trim());
  return projects.includes("*") || (Boolean(projectId) && projects.includes(projectId!));
}
