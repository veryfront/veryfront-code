export function withMockFetch<T>(mock: typeof fetch | undefined, fn: () => T): T {
  const originalFetch = globalThis.fetch;
  const globals: { fetch?: typeof fetch | undefined } = globalThis;
  globals.fetch = mock;

  try {
    return fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

export function createResolvedFetch(response: Response): typeof fetch {
  return (() => Promise.resolve(response)) as typeof fetch;
}

export function createThrowingFetch(error: Error): typeof fetch {
  return (() => {
    throw error;
  }) as typeof fetch;
}
