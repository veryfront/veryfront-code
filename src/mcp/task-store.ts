/**
 * Public API contract for task.
 *
 * @beta
 */
export interface Task {
  taskId: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttl: number;
  pollInterval?: number;
}

import { SERVICE_OVERLOADED } from "#veryfront/errors";

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);
const DEFAULT_POLL_INTERVAL = 2000;
const SWEEP_INTERVAL_MS = 30_000;
const MAX_TASKS = 1000;

/**
 * Implement task store.
 *
 * @beta
 */
export class TaskStore {
  private tasks = new Map<string, Task>();
  private results = new Map<string, unknown>();
  /** taskId -> the caller that created the task (undefined when unauthenticated). */
  private owners = new Map<string, string | undefined>();
  private lastSweep = 0;

  create(ttl: number, owner?: string): Task {
    this.lazySweep();
    if (this.tasks.size >= MAX_TASKS) {
      // The lazy sweep may be throttled even though the store just reached its
      // hard bound. Reclaim newly expired entries before rejecting live work.
      this.sweep();
      if (this.tasks.size >= MAX_TASKS && !this.evictOldest()) {
        throw SERVICE_OVERLOADED.create({
          detail: "Task store capacity reached. Wait for an existing task to finish or expire.",
        });
      }
    }

    const now = new Date().toISOString();
    const task: Task = {
      taskId: crypto.randomUUID(),
      status: "working",
      createdAt: now,
      lastUpdatedAt: now,
      ttl,
      pollInterval: DEFAULT_POLL_INTERVAL,
    };
    this.tasks.set(task.taskId, task);
    this.owners.set(task.taskId, owner);
    return task;
  }

  /** Returns the task only when it is live and belongs to `owner`. */
  get(taskId: string, owner?: string): Task | undefined {
    const task = this.tasks.get(taskId);
    if (!task) return undefined;
    if (this.isExpired(task)) {
      this.remove(taskId);
      return undefined;
    }
    return this.owners.get(taskId) === owner ? task : undefined;
  }

  complete(taskId: string, result: unknown): void {
    const task = this.tasks.get(taskId);
    if (!task || TERMINAL_STATUSES.has(task.status)) return;
    task.status = "completed";
    task.lastUpdatedAt = new Date().toISOString();
    this.results.set(taskId, result);
  }

  fail(taskId: string, message: string): void {
    const task = this.tasks.get(taskId);
    if (!task || TERMINAL_STATUSES.has(task.status)) return;
    task.status = "failed";
    task.statusMessage = message;
    task.lastUpdatedAt = new Date().toISOString();
  }

  cancel(taskId: string, owner?: string): boolean {
    const task = this.get(taskId, owner);
    if (!task || TERMINAL_STATUSES.has(task.status)) return false;
    task.status = "cancelled";
    task.statusMessage = "The task was cancelled by request.";
    task.lastUpdatedAt = new Date().toISOString();
    return true;
  }

  getResult(taskId: string, owner?: string): unknown | undefined {
    const task = this.get(taskId, owner);
    if (!task || !TERMINAL_STATUSES.has(task.status)) return undefined;
    return this.results.get(taskId);
  }

  /** Lists the live tasks that belong to `owner`. */
  list(owner?: string): Task[] {
    this.lazySweep();
    const tasks: Task[] = [];
    for (const [id, task] of this.tasks) {
      // Mirror get(): an expired terminal task is gone, never advertised.
      if (this.isExpired(task)) {
        this.remove(id);
        continue;
      }
      if (this.owners.get(id) !== owner) continue;
      tasks.push(task);
    }
    return tasks;
  }

  clear(): void {
    this.tasks.clear();
    this.results.clear();
    this.owners.clear();
  }

  private remove(taskId: string): void {
    this.tasks.delete(taskId);
    this.results.delete(taskId);
    this.owners.delete(taskId);
  }

  private isExpired(task: Task): boolean {
    // MCP allows cleanup after the creation-based TTL elapses. Veryfront keeps
    // terminal state and results for one full TTL after the terminal transition
    // so long-running tasks still have a result retrieval window.
    if (!TERMINAL_STATUSES.has(task.status)) return false;
    return Date.now() - new Date(task.lastUpdatedAt).getTime() > task.ttl;
  }

  private lazySweep(): void {
    const now = Date.now();
    if (now - this.lastSweep < SWEEP_INTERVAL_MS) return;
    this.lastSweep = now;
    this.sweep();
  }

  private sweep(): void {
    for (const [id, task] of this.tasks) {
      if (this.isExpired(task)) this.remove(id);
    }
  }

  private evictOldest(): boolean {
    // Terminal state can be evicted without losing track of active execution.
    // If every task is active, reject new work instead of exceeding the bound or
    // silently orphaning an in-flight task.
    let oldestTerminal: string | undefined;
    let oldestTerminalTime = Infinity;

    for (const [id, task] of this.tasks) {
      if (!TERMINAL_STATUSES.has(task.status)) continue;
      const created = new Date(task.createdAt).getTime();
      if (created < oldestTerminalTime) {
        oldestTerminalTime = created;
        oldestTerminal = id;
      }
    }

    if (oldestTerminal) {
      this.remove(oldestTerminal);
      return true;
    }

    return false;
  }
}
