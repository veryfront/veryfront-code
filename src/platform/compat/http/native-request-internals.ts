/**
 * Locks the symbol-keyed internals of `Request.prototype` and
 * `Headers.prototype` so project code cannot replace them.
 *
 * Deno keeps a request's headers and a header list behind symbol-keyed
 * members on these prototypes (`Symbol(headers)`, `Symbol(iterable headers)`)
 * and reaches them through the live prototype, even from the accessors the
 * framework captures at load. `Object.getOwnPropertySymbols` exposes those
 * keys, so a replacement installed by project code would run with the
 * request or headers as `this` on every framework read, captured or not.
 * Nothing legitimate replaces these internals, so on Deno they are made
 * non-configurable (and data members non-writable) once, before project code
 * runs; public members such as `get` or `has` are left alone.
 *
 * @module platform/compat/http/native-request-internals
 */

import { primordialPrototypeChain, type PrototypeObject } from "../primordials/accessor.ts";
import { isDeno } from "../runtime.ts";

const ObjectDefineProperty = Object.defineProperty;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectGetOwnPropertySymbols = Object.getOwnPropertySymbols;
const WELL_KNOWN_SYMBOLS: readonly symbol[] = [Symbol.iterator, Symbol.toStringTag];

let locked = false;

/**
 * Make every symbol-keyed member of `target` but the well-known ones
 * non-configurable, and data members non-writable too.
 *
 * @internal Exported for tests.
 */
export function lockSymbolMembers(
  target: typeof Request.prototype | typeof Headers.prototype | Record<PropertyKey, unknown>,
): void {
  const keys = ObjectGetOwnPropertySymbols(target);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    if (WELL_KNOWN_SYMBOLS.includes(key)) continue;
    const descriptor = ObjectGetOwnPropertyDescriptor(target, key);
    if (descriptor === undefined) continue;
    const isData = "value" in descriptor;
    // A non-configurable member can still be writable, and a writable one can
    // still be replaced by assignment; turning `writable` off is the one
    // change a non-configurable data member allows.
    if (!descriptor.configurable && !(isData && descriptor.writable)) continue;
    ObjectDefineProperty(
      target,
      key,
      isData ? { configurable: false, writable: false } : { configurable: false },
    );
  }
}

/**
 * Lock the internals once; later calls are no-ops. Deno only: that is the
 * runtime whose own accessors were shown to reach them, and Node's undici
 * and Bun keep their request state elsewhere, so nothing is changed there.
 *
 * Every prototype in each chain is locked, not only the one the global names.
 * A host that installs `class extends Request {}` as the global (what
 * `@hono/node-server`'s `serve()` does) makes `Request.prototype` the
 * subclass's, which owns no internals: locking only that would leave the
 * native members behind it configurable, and Deno reaches those through the
 * live prototype on every read, captured accessor or not.
 */
export function lockNativeRequestInternals(): void {
  if (locked) return;
  locked = true;
  if (!isDeno) return;
  lockChainSymbolMembers(Request.prototype);
  lockChainSymbolMembers(Headers.prototype);
}

/**
 * {@link lockSymbolMembers} for every prototype in `prototype`'s chain.
 *
 * @internal Exported for tests.
 */
export function lockChainSymbolMembers(prototype: PrototypeObject): void {
  const chain = primordialPrototypeChain(prototype);
  for (let index = 0; index < chain.length; index++) {
    lockSymbolMembers(chain[index]! as Record<PropertyKey, unknown>);
  }
}
