/**
 * Promise resolution reads "then" before handing a value to the caller.
 * Build each async request result with only its own fields, including when
 * an intermediate result will be wrapped in another record.
 */
export function requestRecord<T extends object>(fields: T): T {
  return { __proto__: null, ...fields };
}
