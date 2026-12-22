/**
 * The real global object.
 *
 * The DNT (Deno-to-Node) build replaces `globalThis` references with a
 * polyfilled object, so the Function constructor is used to reach the real
 * global scope. A runtime that disallows code generation from strings is never
 * that build's target, so `globalThis` is the real global there.
 *
 * @module server/native-global
 */
export function resolveNativeGlobal(
  createFunction: (body: string) => () => unknown = (body) => new Function(body) as () => unknown,
): typeof globalThis {
  try {
    return createFunction("return this")() as typeof globalThis;
  } catch {
    return globalThis;
  }
}
