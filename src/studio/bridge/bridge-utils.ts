/**
 * Bridge Utilities
 *
 * Small shared helpers used across bridge modules.
 */

export function debounce<This, Args extends unknown[]>(
  fn: (this: This, ...args: Args) => void,
  ms: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const debounced = function (this: This, ...args: Args) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      fn.apply(this, args);
    }, ms);
  };
  debounced.cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return debounced;
}
