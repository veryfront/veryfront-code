export const SCHEDULE_SUBCOMMANDS = [
  "list",
  "get",
  "update",
  "run",
  "runs",
  "activate",
  "pause",
  "resume",
  "delete",
] as const;

export const SCHEDULE_RUN_STATUSES = [
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
] as const;
