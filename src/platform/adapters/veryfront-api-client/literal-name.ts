/**
 * Whether `path` is the file `name` plus one extension. A pattern search reads
 * `*` as any characters and its `.*` also matches longer names, while a file
 * name is literal text. Stored paths may start with a slash.
 */
export function isNameWithExtension(path: string, name: string): boolean {
  const prefix = `${name.replace(/^\//, "")}.`;
  const stored = path.replace(/^\//, "");
  return stored.startsWith(prefix) && /^(?:d\.ts|[^./]+)$/.test(stored.slice(prefix.length));
}
