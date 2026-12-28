import { FILE_NOT_FOUND } from "#veryfront/errors/error-registry.ts";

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

/**
 * Encode a file path for an API address. A name that itself contains an
 * encoded character is reported as missing: the API would read the decoded name.
 */
export function encodeFilePath(path: string): string {
  if (/%[0-9a-f]{2}/i.test(path)) {
    throw FILE_NOT_FOUND.create({ detail: `404 Not Found: ${path}` });
  }
  return encodeURIComponent(path);
}
