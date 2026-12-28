/**
 * Fields that the public types no longer declare and the runtime still reads.
 * Spread the result into a typed object to test an earlier name.
 */
export function legacyFields(fields: Record<string, unknown>): object {
  return fields;
}
