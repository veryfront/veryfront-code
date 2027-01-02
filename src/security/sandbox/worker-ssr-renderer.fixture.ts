import type { IsolatedSsrRenderer } from "#veryfront/extensions/rendering/index.ts";

export function createIsolatedSsrRenderer(): IsolatedSsrRenderer {
  return {
    createElement(type) {
      return type;
    },
    renderToReadableStream() {
      return Promise.resolve(new ReadableStream<Uint8Array>());
    },
  };
}
