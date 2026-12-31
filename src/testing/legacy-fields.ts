/** Spread these runtime-only fields into a typed object to test legacy names. */
export function legacyFields(fields: Record<string, unknown>): object {
  return fields;
}
