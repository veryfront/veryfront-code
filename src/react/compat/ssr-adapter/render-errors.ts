/** Preserve errors React handles inside Suspense instead of accepting its fallback as success. */
export function createSSRRenderErrorState() {
  let failed = false;
  let firstError: unknown;
  let rejectFailure!: (error: unknown) => void;
  const failure = new Promise<never>((_, reject) => rejectFailure = reject);
  failure.catch(() => {});
  const throwIfFailed = () => {
    if (failed) throw firstError;
  };
  return {
    fail(error: unknown): void {
      if (failed) return;
      failed = true;
      firstError = error;
      rejectFailure(error);
    },
    throwIfFailed,
    wrap(source: ReadableStream<Uint8Array>) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let finished = false;
      const cancel = async (reason: unknown) => {
        if (finished) return;
        finished = true;
        try {
          if (reader) await reader.cancel(reason);
          else await source.cancel(reason);
        } finally {
          reader?.releaseLock();
        }
      };
      let streamController: ReadableStreamDefaultController<Uint8Array>;
      const onFailure = (error: unknown) => {
        if (finished) return;
        streamController.error(error);
        cancel(error).catch(() => {});
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          failure.catch(onFailure);
        },
        async pull(controller) {
          try {
            throwIfFailed();
            reader ??= source.getReader();
            const result = await reader.read();
            if (finished) return;
            throwIfFailed();
            if (result.done) {
              finished = true;
              reader.releaseLock();
              controller.close();
            } else controller.enqueue(result.value);
          } catch (error) {
            controller.error(error);
            await cancel(error).catch(() => {});
          }
        },
        cancel,
      }, { highWaterMark: 0 });
      const ready = (source as { allReady?: Promise<unknown> }).allReady;
      const allReady = ready ? Promise.race([ready.then(throwIfFailed), failure]) : undefined;
      allReady?.catch(() => {});
      return Object.assign(stream, { allReady });
    },
  };
}
