/**
 * Discovery Types
 *
 * Type definitions for the discovery module.
 */

import type { Agent } from "#veryfront/agent/types.ts";
import type { Prompt } from "#veryfront/prompt/types.ts";
import type { Resource } from "#veryfront/resource/types.ts";
import type { Skill } from "#veryfront/skill/types.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import type { Workflow } from "#veryfront/workflow/types.ts";
import type { TaskDefinition } from "#veryfront/task/types.ts";
import type { EvalDefinition } from "#veryfront/eval/types.ts";
import type { ScheduleDefinition } from "#veryfront/schedule/types.ts";
import type { WebhookDefinition } from "#veryfront/webhook/types.ts";
import type { Platform } from "#veryfront/platform/core-platform.ts";
import type { FileSystemAdapter } from "#veryfront/platform/adapters/base.ts";

/**
 * Context for file discovery operations
 */
export interface FileDiscoveryContext {
  /** Report incomplete scans while retaining successful discovery results. */
  onReadError?: (file: string, error: unknown) => void;
  /**
   * End the discovery with a {@link DiscoveryUnavailableError} when a file or
   * directory cannot be read, instead of leaving it out of the result.
   */
  abortOnReadError?: boolean;
  platform: Platform;
  fsAdapter?: FileSystemAdapter;
  /** Stable project or source-snapshot identity for transpiled module reuse. */
  cacheNamespace?: string;
  nodeDeps?: {
    fs: typeof import("node:fs");
    path: typeof import("node:path");
  };
  baseDir?: string;
  /** Explicit host-owned capability for trusted local/dedicated runtimes only. */
  allowHostProjectCodeExecution?: boolean;
  /** See {@link DiscoveryConfig.loadAgentModule}. */
  loadAgentModule?: (file: string) => Promise<unknown>;
  /** Loads every module in place of a host import. Its errors count as for `loadAgentModule`. */
  loadModule?: (file: string) => Promise<unknown>;
  /** Host ownership fence checked immediately before project module evaluation. */
  assertCurrent?: () => Promise<void>;
  /**
   * Overrides compiled-binary detection for the discovery bundler; defaults to
   * `isDenoCompiled`. A compiled binary's npm package set is frozen at build
   * time from the framework's own lock, so project-declared dependencies are
   * inlined from their pinned CDN source instead of left as `npm:` specifiers.
   */
  compiledRuntime?: boolean;
}

/**
 * Configuration for the discovery process
 */
export interface DiscoveryConfig {
  baseDir: string;
  /** Stable project or source-snapshot identity for transpiled module reuse. */
  cacheNamespace?: string;
  toolDirs?: string[];
  agentDirs?: string[];
  /** Select one exact agent file instead of scanning agent directories. */
  agentEntrypoint?: { path: string };
  skillDirs?: string[];
  resourceDirs?: string[];
  promptDirs?: string[];
  workflowDirs?: string[];
  taskDirs?: string[];
  scheduleDirs?: string[];
  webhookDirs?: string[];
  evalDirs?: string[];
  verbose?: boolean;
  fsAdapter?: FileSystemAdapter;
  /** Explicit host-owned capability required before executable modules are imported. */
  allowHostProjectCodeExecution?: boolean;
  /**
   * Loads agent, tool, resource and prompt modules in place of a host import, for a runtime that
   * evaluates them elsewhere. Other modules still need the host capability.
   * A {@link DiscoveryUnavailableError} ends the discovery; any other error is
   * the module's own and is reported for its file.
   */
  loadAgentModule?: (file: string) => Promise<unknown>;
  /** Host ownership fence checked immediately before project module evaluation. */
  assertCurrent?: () => Promise<void>;
}

/**
 * Result of the discovery process
 */
export interface DiscoveryResult {
  tools: Map<string, Tool>;
  agents: Map<string, Agent>;
  skills: Map<string, Skill>;
  resources: Map<string, Resource>;
  prompts: Map<string, Prompt>;
  workflows: Map<string, Workflow>;
  tasks: Map<string, TaskDefinition>;
  schedules: Map<string, ScheduleDefinition>;
  webhooks: Map<string, WebhookDefinition>;
  evals: Map<string, EvalDefinition>;
  errors: Array<{ file: string; error: Error }>;
  /** Diagnostics from the exact agent source and capabilities discovered within that source. */
  agentEntrypointErrors?: Array<{ file: string; error: Error }>;
}

/**
 * Handler for discovering specific item types
 */
export interface DiscoveryHandler<T, Candidate = T, Prepared = Candidate> {
  typeName: string;
  validate: (item: unknown) => item is Candidate;
  /** Validate and capture a candidate before it participates in ID fallback selection. */
  prepare?: (item: Candidate) => Prepared;
  getId: (item: Candidate, file: string, dir: string, exportNameFallback?: string) => string;
  /** Whether the item declares its own id, which then wins over the export-name fallback. */
  hasDeclaredId?: (item: Candidate) => boolean;
  /** Whether an index-module export under `id` only re-exports an already registered item. */
  isReexport?: (id: string, item: Candidate, registered: ReadonlyMap<string, T>) => boolean;
  register: (
    id: string,
    item: Candidate,
    file: string,
    dir: string,
    exportName?: string,
    prepared?: Prepared,
  ) => T;
  getResultMap: (result: DiscoveryResult) => Map<string, T>;
}

/** Thrown when modules cannot be loaded at the moment, whatever they contain. See its cause. */
export class DiscoveryUnavailableError extends Error {}
