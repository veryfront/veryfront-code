// The page's modules and the host each load their own copy of this file.
const DIRECT_CALL = Symbol.for("veryfront.react.direct-component-call");
const owner = globalThis as typeof globalThis & { [DIRECT_CALL]?: boolean };

// The RSC tree walker has no React dispatcher. Restore the outer scope
// before awaiting a result so other renders never inherit this call.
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
