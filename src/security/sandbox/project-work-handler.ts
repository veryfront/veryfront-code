/**
 * What the worker script gives a handler of project work.
 *
 * @module security/sandbox/project-work-handler
 */

export interface ProjectWorkInvocation {
  /** Exports of the evaluated project module. */
  readonly module: Readonly<Record<string, unknown>>;
  /** Content identity of that module; equal ids share one evaluated module. */
  readonly moduleId: string;
  /** The request's JSON input, not yet validated. */
  readonly input: unknown;
  /** Aborts when the request is cancelled or passes its deadline. */
  readonly signal: AbortSignal;
}

/**
 * Runs one kind of project work and returns a JSON value. It is called inside
 * the request's project environment, integration policy, console and host
 * service scope.
 */
export type ProjectWorkHandler = (invocation: ProjectWorkInvocation) => Promise<unknown>;
