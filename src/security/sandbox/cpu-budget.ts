/**
 * CPU budget of the current process, for sizing worker concurrency.
 *
 * Inside a container, `navigator.hardwareConcurrency` and `os.cpus()` report
 * the host's cores, not the CPU the container may use. A container limited
 * to one CPU on a 16-core host would otherwise size itself for 16. The Linux
 * CFS quota is the real budget: cgroup v2 publishes it in `cpu.max` as
 * `<quota> <period>` (or `max <period>` when unlimited), and cgroup v1 in
 * `cpu.cfs_quota_us` (`-1` when unlimited) and `cpu.cfs_period_us`.
 *
 * @module security/sandbox/cpu-budget
 */

/** Where the CPU budget came from. */
export type CpuBudgetSource = "cgroup_v2" | "cgroup_v1" | "hardware_concurrency" | "default";

export interface CpuBudget {
  /** CPUs the process may use; may be fractional (a quota of 1.5 CPUs is 1.5). */
  cpus: number;
  source: CpuBudgetSource;
}

/** Reads a whole text file, or throws when it is missing or unreadable. */
export type CpuBudgetFileReader = (path: string) => string;

export const CGROUP_V2_CPU_MAX_PATH = "/sys/fs/cgroup/cpu.max";
export const CGROUP_V1_CPU_DIRECTORIES: readonly string[] = Object.freeze([
  "/sys/fs/cgroup/cpu",
  "/sys/fs/cgroup/cpu,cpuacct",
]);

function parsePositiveNumber(text: string): number | null {
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Parse cgroup v2 `cpu.max`. Returns the CPU count the quota allows, or null
 * when the quota is unlimited (`max`) or the content is malformed.
 */
export function parseCgroupV2CpuMax(content: string): number | null {
  const fields = content.trim().split(/\s+/);
  if (fields.length !== 2) return null;
  const [quotaText, periodText] = fields as [string, string];
  if (quotaText === "max") return null;
  const quota = parsePositiveNumber(quotaText);
  const period = parsePositiveNumber(periodText);
  if (quota === null || period === null) return null;
  return quota / period;
}

/**
 * Parse cgroup v1 `cpu.cfs_quota_us` and `cpu.cfs_period_us`. Returns the CPU
 * count the quota allows, or null when unlimited (`-1`) or malformed.
 */
export function parseCgroupV1CpuQuota(quotaContent: string, periodContent: string): number | null {
  const quota = parsePositiveNumber(quotaContent.trim());
  const period = parsePositiveNumber(periodContent.trim());
  if (quota === null || period === null) return null;
  return quota / period;
}

function tryRead(read: CpuBudgetFileReader, path: string): string | null {
  try {
    return read(path);
  } catch {
    // Missing, unreadable or permission-denied: no quota information here.
    return null;
  }
}

function readCgroupQuota(
  read: CpuBudgetFileReader,
): { cpus: number; source: "cgroup_v2" | "cgroup_v1" } | null {
  const v2 = tryRead(read, CGROUP_V2_CPU_MAX_PATH);
  if (v2 !== null) {
    const cpus = parseCgroupV2CpuMax(v2);
    // A readable `max` means cgroup v2 with no quota: v1 files cannot apply.
    return cpus === null ? null : { cpus, source: "cgroup_v2" };
  }
  for (const directory of CGROUP_V1_CPU_DIRECTORIES) {
    const quota = tryRead(read, `${directory}/cpu.cfs_quota_us`);
    if (quota === null) continue;
    const period = tryRead(read, `${directory}/cpu.cfs_period_us`);
    if (period === null) continue;
    const cpus = parseCgroupV1CpuQuota(quota, period);
    return cpus === null ? null : { cpus, source: "cgroup_v1" };
  }
  return null;
}

function defaultReader(path: string): string {
  if (typeof Deno === "undefined" || typeof Deno.readTextFileSync !== "function") {
    throw new Error("Synchronous file reads are unavailable");
  }
  return Deno.readTextFileSync(path);
}

function defaultHardwareConcurrency(): number | undefined {
  const value = (globalThis.navigator as { hardwareConcurrency?: unknown } | undefined)
    ?.hardwareConcurrency;
  return typeof value === "number" ? value : undefined;
}

/** The visible core count, or undefined when it is missing or unusable. */
function visibleCores(hardwareConcurrency: () => number | undefined): number | undefined {
  let value: number | undefined;
  try {
    value = hardwareConcurrency();
  } catch {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return undefined;
  return Math.floor(value);
}

/**
 * Resolve the CPUs this process may use: the cgroup CFS quota when one is
 * set, capped by the visible cores; otherwise the visible cores; otherwise 1.
 * Never throws.
 */
export function resolveCpuBudget(
  read: CpuBudgetFileReader = defaultReader,
  hardwareConcurrency: () => number | undefined = defaultHardwareConcurrency,
): CpuBudget {
  const cores = visibleCores(hardwareConcurrency);
  const quota = readCgroupQuota(read);
  if (quota) {
    return {
      cpus: cores === undefined ? quota.cpus : Math.min(quota.cpus, cores),
      source: quota.source,
    };
  }
  if (cores !== undefined) return { cpus: cores, source: "hardware_concurrency" };
  return { cpus: 1, source: "default" };
}

/**
 * Worker threads one project may keep busy per kind of work: half the CPU
 * budget, rounded down, and at least one.
 *
 * A worker is one thread, and CPU-bound project code keeps that thread on a
 * core. Capping one project at half the budget leaves the other half for the
 * host's own event loop and for other projects, so a project running
 * CPU-bound code cannot take every core. With a budget of 1 or 2 CPUs a
 * project keeps one thread busy; with 4, two; with 8, four. Requests waiting
 * on I/O share a busy thread, so this bounds CPU, not requests in flight.
 */
export function projectConcurrencyForCpuBudget(cpus: number): number {
  if (!Number.isFinite(cpus) || cpus <= 0) return 1;
  return Math.max(1, Math.floor(cpus / 2));
}
