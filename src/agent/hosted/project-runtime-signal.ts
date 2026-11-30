const apply = Reflect.apply;
const Controller = AbortController;
const abortController = AbortController.prototype.abort;
const controllerSignal = Object.getOwnPropertyDescriptor(AbortController.prototype, "signal")!.get!;
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
const signalReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason")!.get!;
const addListener = EventTarget.prototype.addEventListener;
const removeListener = EventTarget.prototype.removeEventListener;
const createObject = Object.create;

/** Deliver authored cancellation callbacks inside the same trusted scope as execution. */
export function bindProjectRuntimeSignal(
  original: AbortSignal,
  runProject: <T>(operation: () => T) => T,
) {
  const controller = new Controller();
  const signal = apply(controllerSignal, controller, []) as AbortSignal;
  const forward = () =>
    runProject(() => apply(abortController, controller, [apply(signalReason, original, [])]));
  const listenerOptions = createObject(null) as AddEventListenerOptions;
  listenerOptions.once = true;
  apply(addListener, original, ["abort", forward, listenerOptions]);
  if (apply(signalAborted, original, [])) forward();
  return {
    signal,
    dispose: () => {
      apply(removeListener, original, ["abort", forward]);
    },
  };
}
