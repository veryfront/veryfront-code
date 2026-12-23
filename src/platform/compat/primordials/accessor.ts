// Resolve an intrinsic accessor along a prototype chain instead of reading it
// as an own property. The global `Request` is not always the runtime's own
// constructor: a host that wraps it (`@hono/node-server`'s `serve()` installs
// `class extends Request {}`) or a polyfill keeps the native prototype one hop
// further up, where the accessor a module wants to capture still lives. Reading
// it with `Object.getOwnPropertyDescriptor(Request.prototype, key)!.get!` then
// throws at module load, which fails the whole importing graph.
//
// Keep this module dependency-free so low-level compatibility code and higher
// framework layers can share it without introducing an import cycle.
const ReflectApply = Reflect.apply;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectHasOwn = Object.hasOwn;
const ObjectPrototype = Object.prototype;

/**
 * The prototypes `prototype` inherits from, itself first and `Object.prototype`
 * excluded. Walking this is what reaches a native accessor behind a subclass
 * or a polyfill installed as the global. `Object.prototype` is left out because
 * no intrinsic defines its instance members there, and a module that cares
 * about it checks it separately.
 */
export function primordialPrototypeChain(prototype: object): readonly object[] {
  const chain: object[] = [];
  let current: object | null = prototype;
  while (current !== null && current !== ObjectPrototype) {
    chain[chain.length] = current;
    current = ObjectGetPrototypeOf(current) as object | null;
  }
  return chain;
}

/**
 * The getter of the first accessor named `key` in `prototype`'s chain, or
 * `undefined` when no prototype there has one. A data property shadowing the
 * accessor stops the walk: the value below it is not what a read would reach,
 * so a caller that must not run replaced code gets `undefined` and refuses.
 *
 * The descriptor's `get` is read as an own field: a plain descriptor inherits
 * from `Object.prototype`, so a data property's missing `get` would otherwise
 * pick up whatever project code planted there.
 */
export function resolveInheritedGetter(
  prototype: object,
  key: PropertyKey,
): ((this: unknown) => unknown) | undefined {
  const chain = primordialPrototypeChain(prototype);
  for (let index = 0; index < chain.length; index++) {
    const descriptor = ObjectGetOwnPropertyDescriptor(chain[index]!, key);
    if (descriptor === undefined) continue;
    const getter = ReflectApply(ObjectHasOwn, undefined, [descriptor, "get"])
      ? descriptor.get
      : undefined;
    return typeof getter === "function" ? getter as (this: unknown) => unknown : undefined;
  }
  return undefined;
}

/**
 * A reader for `intrinsic.prototype[key]`, resolved when the calling module
 * loads and applied through a captured `Reflect.apply`.
 *
 * The resolution happens at load, before project code could replace the
 * accessor, but the refusal happens at the call: an intrinsic with no
 * reachable accessor must not fail the load of every module that imports the
 * one capturing it, which is the failure this exists to prevent. Reading the
 * member by name instead is not an option where these are used, because that
 * runs whatever took its place with the request, credential headers and all,
 * as `this`.
 */
export function captureInheritedGetter<T>(
  prototype: object,
  key: PropertyKey,
  intrinsic: string,
): (target: unknown) => T {
  const getter = resolveInheritedGetter(prototype, key);
  return (target: unknown): T => {
    if (getter === undefined) {
      throw new TypeError(
        `Refused to read ${intrinsic}.${String(key)}: the global ${intrinsic} has no ` +
          `${String(key)} accessor on its prototype chain, so it cannot be read without going ` +
          `through a member project code can replace. Do not replace the global ${intrinsic} ` +
          `with a polyfill that exposes ${String(key)} as an instance field.`,
      );
    }
    return ReflectApply(getter, target, []) as T;
  };
}
