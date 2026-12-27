/**
 * Path Utilities
 *
 * Shared path resolution utilities for CLI commands.
 */

import { cwd } from "veryfront/internal/platform";
import { join } from "veryfront/internal/platform/path";

/**
 * Resolve a path relative to cwd if not absolute
 */
export function resolvePath(path: string): string {
  return path.startsWith("/") ? path : join(cwd(), path);
}
