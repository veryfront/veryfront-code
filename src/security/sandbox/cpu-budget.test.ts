import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  CGROUP_V2_CPU_MAX_PATH,
  parseCgroupV1CpuQuota,
  parseCgroupV2CpuMax,
  projectConcurrencyForCpuBudget,
  resolveCpuBudget,
} from "./cpu-budget.ts";

function files(contents: Record<string, string>): (path: string) => string {
  return (path) => {
    const content = contents[path];
    if (content === undefined) throw new Deno.errors.NotFound(path);
    return content;
  };
}

describe("parseCgroupV2CpuMax", () => {
  it("reads a quota and period as a CPU count", () => {
    assertEquals(parseCgroupV2CpuMax("100000 100000\n"), 1);
    assertEquals(parseCgroupV2CpuMax("150000 100000"), 1.5);
    assertEquals(parseCgroupV2CpuMax("50000 100000"), 0.5);
    assertEquals(parseCgroupV2CpuMax("400000 100000"), 4);
  });

  it("treats an unlimited quota as no budget", () => {
    assertEquals(parseCgroupV2CpuMax("max 100000\n"), null);
  });

  it("rejects malformed content", () => {
    for (const content of ["", "100000", "abc 100000", "100000 0", "-1 100000", "1 2 3"]) {
      assertEquals(parseCgroupV2CpuMax(content), null, content);
    }
  });
});

describe("parseCgroupV1CpuQuota", () => {
  it("reads quota and period files as a CPU count", () => {
    assertEquals(parseCgroupV1CpuQuota("100000\n", "100000\n"), 1);
    assertEquals(parseCgroupV1CpuQuota("200000", "100000"), 2);
  });

  it("treats -1 as no budget and rejects malformed content", () => {
    assertEquals(parseCgroupV1CpuQuota("-1\n", "100000\n"), null);
    assertEquals(parseCgroupV1CpuQuota("", "100000"), null);
    assertEquals(parseCgroupV1CpuQuota("100000", "0"), null);
  });
});

describe("resolveCpuBudget", () => {
  it("uses the cgroup v2 quota instead of the host's cores", () => {
    const budget = resolveCpuBudget(
      files({ [CGROUP_V2_CPU_MAX_PATH]: "100000 100000\n" }),
      () => 16,
    );
    assertEquals(budget, { cpus: 1, source: "cgroup_v2" });
  });

  it("uses the cgroup v1 quota when cgroup v2 is absent", () => {
    const budget = resolveCpuBudget(
      files({
        "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us": "200000\n",
        "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us": "100000\n",
      }),
      () => 16,
    );
    assertEquals(budget, { cpus: 2, source: "cgroup_v1" });
  });

  it("never reports more CPUs than the visible cores", () => {
    const budget = resolveCpuBudget(
      files({ [CGROUP_V2_CPU_MAX_PATH]: "800000 100000" }),
      () => 4,
    );
    assertEquals(budget, { cpus: 4, source: "cgroup_v2" });
  });

  it("falls back to the visible cores when no quota is set", () => {
    assertEquals(
      resolveCpuBudget(files({ [CGROUP_V2_CPU_MAX_PATH]: "max 100000" }), () => 8),
      { cpus: 8, source: "hardware_concurrency" },
    );
    assertEquals(
      resolveCpuBudget(
        files({
          "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1",
          "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
        }),
        () => 8,
      ),
      { cpus: 8, source: "hardware_concurrency" },
    );
  });

  it("falls back without failing when the files are missing or unreadable", () => {
    assertEquals(resolveCpuBudget(files({}), () => 6), {
      cpus: 6,
      source: "hardware_concurrency",
    });
    const denied = () => {
      throw new Deno.errors.PermissionDenied("denied");
    };
    assertEquals(resolveCpuBudget(denied, () => 2), { cpus: 2, source: "hardware_concurrency" });
    assertEquals(resolveCpuBudget(files({}), () => undefined), { cpus: 1, source: "default" });
    assertEquals(
      resolveCpuBudget(files({}), () => {
        throw new Error("unavailable");
      }),
      { cpus: 1, source: "default" },
    );
  });
});

describe("projectConcurrencyForCpuBudget", () => {
  it("allows one project half the CPU budget, at least one", () => {
    assertEquals(projectConcurrencyForCpuBudget(0.5), 1);
    assertEquals(projectConcurrencyForCpuBudget(1), 1);
    assertEquals(projectConcurrencyForCpuBudget(1.5), 1);
    assertEquals(projectConcurrencyForCpuBudget(2), 1);
    assertEquals(projectConcurrencyForCpuBudget(3), 1);
    assertEquals(projectConcurrencyForCpuBudget(4), 2);
    assertEquals(projectConcurrencyForCpuBudget(16), 8);
    assertEquals(projectConcurrencyForCpuBudget(Number.NaN), 1);
  });
});
