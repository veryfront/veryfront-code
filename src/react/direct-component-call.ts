// The page's modules and the host each load their own copy of this file.
const DIRECT_CALL = Symbol.for("veryfront.react.direct-component-call");
const owner = globalThis as typeof globalThis & { [DIRECT_CALL]?: boolean };

/**
 * Call a component as a plain function, outside a React render, as the RSC tree
 * processor does. Hooks throw there, so framework hooks that compiled content
 * uses check {@link isDirectComponentCall} first. Covers only the synchronous
 * part of the call.
 */
export function callComponentDirectly<Result>(call: () => Result): Result {
  const outer = owner[DIRECT_CALL];
  owner[DIRECT_CALL] = true;
  try {
    return call();
  } finally {
    owner[DIRECT_CALL] = outer;
  }
}

export function isDirectComponentCall(): boolean {
  return owner[DIRECT_CALL] === true;
}
