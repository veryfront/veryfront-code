/**
 * Node test reporter that records one wall-clock duration per test file.
 *
 * With process isolation the runner wraps each file in a top-level test whose
 * name is the file path; its `test:complete` duration covers process start,
 * module loading and every test in the file. That is the cost the shard
 * planner balances, so it is what `scripts/test/node-durations.json` stores.
 * Each line is the prefix below and `{"file":"<repo-relative path>","ms":<n>}`.
 */
import { isAbsolute, relative, sep } from "node:path";
import process from "node:process";

/** Marks timing lines among the spec reporter's output in CI logs. */
export const TIMING_LINE_PREFIX = "vf-node-file-timing ";

/** Returns the repo-relative file path when the event is a whole-file result. */
export function fileTimingFromEvent(event, cwd = process.cwd()) {
  if (event?.type !== "test:complete") return undefined;
  const data = event.data ?? {};
  const duration = data.details?.duration_ms;
  if (
    data.nesting !== 0 || typeof data.file !== "string" ||
    typeof data.name !== "string" || typeof duration !== "number" ||
    !Number.isFinite(duration)
  ) {
    return undefined;
  }
  const file = isAbsolute(data.file) ? relative(cwd, data.file) : data.file;
  const name = isAbsolute(data.name) ? relative(cwd, data.name) : data.name;
  if (name !== file) return undefined;
  return { file: file.split(sep).join("/"), ms: Math.round(duration) };
}

export default async function* timingReporter(source) {
  for await (const event of source) {
    const timing = fileTimingFromEvent(event);
    if (timing) yield `${TIMING_LINE_PREFIX}${JSON.stringify(timing)}\n`;
  }
}
