/**
 * Runs independent, read-only `deno task` checks concurrently.
 *
 * `lint:ci`, `verify` and `verify:quick` used to chain about 30 audit scripts
 * with `&&`, one Deno process at a time. Each audit only reads the tree, so
 * running them side by side keeps the same pass/fail result in less time.
 *
 * Each task's output is buffered and printed whole when that task ends, so
 * logs stay readable. Every task runs to completion even after a failure, so
 * one run reports all failing checks; the exit code is non-zero if any failed.
 *
 * Only put tasks here that write nothing to the working tree.
 *
 * Usage: deno run --allow-read=deno.json --allow-run=deno \
 *   scripts/lint/run-parallel-tasks.ts lint:style lint:ban-zod ...
 */

/** Path that marks a task-chain entry as a parallel group. */
export const PARALLEL_RUNNER_PATH = "scripts/lint/run-parallel-tasks.ts";

/**
 * Splits a `deno.json` task chain on ` && ` and expands any parallel group
 * entry into one `deno task <name>` entry per task, in the order listed.
 * Tests that assert a chain runs a given check use this, so moving a check
 * into a parallel group does not hide it.
 */
export function expandTaskChain(chain: string): string[] {
  return chain.split(" && ").flatMap((command) => {
    const words = command.split(" ");
    const at = words.indexOf(PARALLEL_RUNNER_PATH);
    if (at === -1) return [command];
    return words.slice(at + 1).filter(Boolean).map((name) => `deno task ${name}`);
  });
}

export interface TaskResult {
  name: string;
  success: boolean;
  seconds: number;
  output: Uint8Array;
}

export type TaskRunner = (name: string) => Promise<Omit<TaskResult, "name" | "seconds">>;

/** Runs `names` with at most `concurrency` at once; results keep input order. */
export async function runTasks(
  names: readonly string[],
  concurrency: number,
  run: TaskRunner,
  onDone: (result: TaskResult) => void = () => {},
): Promise<TaskResult[]> {
  const results: TaskResult[] = new Array(names.length);
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const index = next++;
      const name = names[index]!;
      const started = performance.now();
      const { success, output } = await run(name);
      const result = { name, success, output, seconds: (performance.now() - started) / 1000 };
      results[index] = result;
      onDone(result);
    }
  };
  const workers = Math.max(1, Math.min(concurrency, names.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function runDenoTask(name: string): Promise<{ success: boolean; output: Uint8Array }> {
  const child = new Deno.Command("deno", {
    args: ["task", name],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  // Interleave stdout and stderr into one buffer in arrival order.
  const chunks: Uint8Array[] = [];
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) chunks.push(chunk);
  };
  const [status] = await Promise.all([child.status, drain(child.stdout), drain(child.stderr)]);
  return { success: status.success, output: concat(chunks) };
}

async function main(names: string[]): Promise<number> {
  if (names.length === 0) {
    console.error(`usage: deno run ... ${PARALLEL_RUNNER_PATH} <task> [<task> ...]`);
    return 2;
  }
  const tasks = JSON.parse(await Deno.readTextFile("deno.json")).tasks ?? {};
  const unknown = names.filter((name) => !(name in tasks));
  if (unknown.length > 0) {
    console.error(`unknown deno task(s): ${unknown.join(", ")}`);
    return 2;
  }
  if (new Set(names).size !== names.length) {
    console.error("a task is listed more than once");
    return 2;
  }

  const concurrency = Math.max(1, navigator.hardwareConcurrency || 4);
  const encoder = new TextEncoder();
  const results = await runTasks(names, concurrency, runDenoTask, (result) => {
    const status = result.success ? "ok" : "FAILED";
    Deno.stdout.writeSync(
      encoder.encode(`\n── ${result.name} (${result.seconds.toFixed(1)}s, ${status})\n`),
    );
    Deno.stdout.writeSync(result.output);
  });

  const failed = results.filter((result) => !result.success);
  console.log(
    `\n${names.length - failed.length}/${names.length} parallel checks passed` +
      (failed.length ? `; failed: ${failed.map((result) => result.name).join(", ")}` : ""),
  );
  return failed.length ? 1 : 0;
}

if (import.meta.main) Deno.exit(await main(Deno.args));
