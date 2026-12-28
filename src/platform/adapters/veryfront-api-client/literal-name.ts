/**
 * Whether a file found by a pattern search is named by `name` itself. The
 * search reads `*` as any characters, while a file name is literal text.
 * Stored paths may start with a slash.
 */
export function startsWithLiteralName(path: string, name: string): boolean {
  return path.replace(/^\//, "").startsWith(name.replace(/^\//, ""));
}
