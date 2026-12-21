/**
 * Process-wide hand-off for samples recorded inside an executor pod.
 *
 * The executor holds no metrics export target and no internal credential, so
 * `veryfront/metrics` hands each sample to this sink and the executor entrypoint
 * forwards it to the host over the run's channel. This module is not part of the
 * public `veryfront/metrics` surface: only the trusted entrypoint installs a sink.
 *
 * @module metrics/executor-sink
 */

export type ExecutorMetricKind = "counter" | "histogram" | "gauge";

export type ExecutorMetricAttributeValue = string | number | boolean;

export interface ExecutorMetricSample {
  kind: ExecutorMetricKind;
  name: string;
  value: number;
  attributes: Record<string, ExecutorMetricAttributeValue>;
}

export type ExecutorMetricsSink = (sample: ExecutorMetricSample) => void;

let installed: ExecutorMetricsSink | undefined;

/** Install the executor's sink once. Returns the function that removes it. */
export function installExecutorMetricsSink(sink: ExecutorMetricsSink): () => void {
  if (installed !== undefined) throw new TypeError("Executor metrics sink is already installed");
  installed = sink;
  return () => {
    if (installed === sink) installed = undefined;
  };
}

export function getExecutorMetricsSink(): ExecutorMetricsSink | undefined {
  return installed;
}
