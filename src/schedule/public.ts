/**
 * Source-defined recurring schedules for Veryfront projects.
 *
 * @module schedule
 *
 * @example Run a workflow every weekday morning
 * ```ts
 * import { schedule } from "veryfront/schedule";
 *
 * export default schedule({
 *   id: "daily-support-triage",
 *   schedule: "0 9 * * 1-5",
 *   timezone: "Europe/Stockholm",
 *   target: { kind: "workflow", id: "escalate-ticket" },
 *   input: { severity: "high" },
 *   health: { maxStalenessSeconds: 1800 },
 * });
 * ```
 */
export { isScheduleDefinition, schedule } from "./index.ts";
export type {
  AgentScheduleConfig,
  ScheduleAgentMessage,
  ScheduleConcurrencyPolicy,
  ScheduleConfig,
  ScheduleDefinition,
  ScheduleHealth,
  ScheduleIntegrationRequirement,
  ScheduleIntegrationRequirementConfig,
  ScheduleIntegrationResource,
  ScheduleIntegrationResourceIdentity,
} from "./index.ts";
