/**
 * Plants a `get` accessor on `Object.prototype`, as project code sharing the
 * isolate can, so a test can pin that a descriptor read does not pick it up.
 *
 * A descriptor returned by `Object.getOwnPropertyDescriptor` is an ordinary
 * object inheriting from `Object.prototype`, so a data descriptor's missing
 * `get` resolves there. Anything reading `descriptor.get` without checking it
 * is own would run this.
 */
export function withObjectPrototypeGetter<T>(
  replacement: () => unknown,
  body: () => T,
): { readonly result: T; readonly observed: boolean } {
  let observed = false;
  Object.defineProperty(Object.prototype, "get", {
    configurable: true,
    get() {
      observed = true;
      return replacement();
    },
  });
  try {
    return { result: body(), observed };
  } finally {
    delete (Object.prototype as Record<string, unknown>)["get"];
  }
}
