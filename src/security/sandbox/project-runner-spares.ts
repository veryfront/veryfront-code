/**
 * Project runner spares
 *
 * Starting a runner process takes longer than starting a worker, and a
 * project's first request waits for it. This keeps a few runners started ahead
 * of time. A spare is connected and waiting, and holds no project's code or
 * data. It is handed to one project and never taken back: when that project's
 * worker ends, the process ends with it.
 *
 * @module security/sandbox/project-runner-spares
 */

import { serverLogger } from "#veryfront/utils";
import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { unrefTimer } from "#veryfront/platform/compat/process.ts";
import {
  canPrestartProjectRunner,
  type ProjectRunnerPermissions,
  ProjectRunnerProcess,
} from "./project-runner-process.ts";

const logger = serverLogger.component("project-runner-spares");

/** How long to wait before starting another spare after one failed. */
export const RUNNER_SPARE_RETRY_DELAY_MS = 5_000;

export interface ProjectRunnerSparesOptions {
  /** Override for tests: the command that starts a runner, without the socket path. */
  command?: readonly string[];
  startTimeoutMs?: number;
  retryDelayMs?: number;
}

export class ProjectRunnerSpares {
  private readonly spares: ProjectRunnerProcess[] = [];
  private readonly retryDelayMs: number;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly count: number,
    private readonly options: ProjectRunnerSparesOptions = {},
  ) {
    this.retryDelayMs = options.retryDelayMs ?? RUNNER_SPARE_RETRY_DELAY_MS;
    this.fill();
  }

  /** How many spares are started and not yet handed out. */
  get size(): number {
    return this.spares.length;
  }

  /**
   * Hand the oldest spare to a project and start a replacement. Without
   * permissions the caller adopts them itself, once it knows them: they can
   * name files that only exist after the runner does. Returns null when there
   * is none; the caller then starts a runner itself.
   */
  take(permissions?: Readonly<ProjectRunnerPermissions>): ProjectRunnerProcess | null {
    const spare = this.spares.shift();
    if (!spare) return null;
    spare.onerror = null;
    if (permissions) spare.adopt(permissions);
    this.fill();
    return spare;
  }

  /** Stop every spare and wait until its process has exited. */
  async dispose(): Promise<void> {
    this.disposed = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const spares = this.spares.splice(0);
    for (const spare of spares) {
      spare.onerror = null;
      spare.terminate();
    }
    await Promise.all(spares.map((spare) => spare.closed));
  }

  private fill(): void {
    if (this.disposed || this.retryTimer !== undefined) return;
    if (!canPrestartProjectRunner(this.options.command)) return;
    // A spare belongs to no project until it is handed out.
    runOutsideRequests(() => {
      while (this.spares.length < this.count) this.startSpare();
    });
  }

  private startSpare(): void {
    const spare = new ProjectRunnerProcess({
      command: this.options.command,
      startTimeoutMs: this.options.startTimeoutMs,
    });
    spare.onerror = () => runOutsideRequests(() => this.handleFailure(spare));
    this.spares.push(spare);
    spare.prestart();
  }

  /**
   * A spare that failed is dropped. The next one starts after a delay, so a
   * host that cannot start runners does not start them in a loop.
   */
  private handleFailure(spare: ProjectRunnerProcess): void {
    const index = this.spares.indexOf(spare);
    if (index !== -1) this.spares.splice(index, 1);
    logger.warn("A spare project runner failed", { reason: spare.failureReason });
    if (this.disposed || this.retryTimer !== undefined) return;
    this.retryTimer = runOutsideRequests(() =>
      setTimeout(() => {
        this.retryTimer = undefined;
        this.fill();
      }, this.retryDelayMs)
    );
    unrefTimer(this.retryTimer);
  }
}
