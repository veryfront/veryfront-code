import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { parse } from "#std/yaml/parse";

function record(value: unknown): Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

Deno.test("release announcements have a lightweight hourly, quiet and manual entrypoint", async () => {
  const workflow = record(parse(
    await Deno.readTextFile(
      new URL("../../../.github/workflows/announce-framework.yml", import.meta.url),
    ),
  ));
  const triggers = record(workflow.on);
  assertEquals(triggers.schedule, [{ cron: "17 * * * *" }, { cron: "*/5 * * * *" }]);
  assert(record(record(triggers.workflow_dispatch).inputs).version);
  assert(record(record(triggers.workflow_call).inputs).version);
  const jobs = record(workflow.jobs);
  assertEquals(Object.keys(jobs), ["announce"]);
  const job = record(jobs.announce);
  assertEquals(job.concurrency, { group: "veryfront-current-release", queue: "max" });
  assert(String(job.if).includes("github.ref == 'refs/heads/main'"));
  assertEquals(
    job.if,
    "${{ github.ref == 'refs/heads/main' && (github.event_name != 'schedule' || github.event.schedule == '17 * * * *' || vars.FRAMEWORK_QUIET_ANNOUNCEMENT_DISABLED != 'true') }}",
  );
  assertEquals(job.permissions, { contents: "write" });
  const steps = (job.steps as unknown[]).map(record);
  const checkout = steps.find((step) => String(step.uses).startsWith("actions/checkout@"));
  assertEquals(record(checkout?.with)["persist-credentials"], false);
  const dispatch = steps.find((step) => step.name === "Select and announce release");
  assertEquals(dispatch?.run, "node scripts/ci/release-announcement.mjs");
  assertEquals(
    record(dispatch?.env).MODE,
    "${{ inputs.mode || (github.event_name == 'schedule' && (github.event.schedule == '17 * * * *' && 'schedule' || 'quiet') || 'manual') }}",
  );
  assertEquals(record(dispatch?.env).VERSION, "${{ inputs.version }}");
});
