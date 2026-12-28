/**
 * App Utilities
 *
 * Helper functions for project creation and management.
 */

import type { AppState } from "./state.ts";

export function getLocalProjectsFromState(
  appState: AppState,
): Array<{ slug: string; path: string }> {
  const result: Array<{ slug: string; path: string }> = [];
  for (const item of appState.projects.items) {
    if (item.data) {
      result.push({ slug: item.data.slug, path: item.data.path });
    }
  }
  return result;
}
