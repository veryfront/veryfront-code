import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { __resetOperatorVeryfrontApiOriginsForTests } from "#veryfront/security/http/outbound-fetch.ts";
import {
  _resetEnvironmentConfig,
  createTestEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { deleteHostSecret } from "#cli/process-env";
import { saveToken } from "#cli/auth/token-store";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { setJsonMode } from "../../../../../../cli/shared/json-output.ts";
import { cliLogger, setQuietMode } from "../../../../../../cli/utils/index.ts";
import { handleScheduleCommand } from "../../../../../../cli/commands/schedule/handler.ts";
import { handleSchedulesCommand } from "../../../../../../cli/commands/schedules/handler.ts";
import { handleWebhookCommand } from "../../../../../../cli/commands/webhook/handler.ts";
import { handleWebhooksCommand } from "../../../../../../cli/commands/webhooks/handler.ts";

const ENV_KEYS = [
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_SERVICE_LAYER",
  "XDG_CONFIG_HOME",
] as const;

const SCHEDULE_LISTINGS: ReadonlyArray<readonly [string, (projectDir: string) => Promise<void>]> = [
  [
    "schedule list",
    (dir) => handleScheduleCommand({ _: ["schedule", "list"], "project-dir": dir }),
  ],
  ["schedule", (dir) => handleScheduleCommand({ _: ["schedule"], "project-dir": dir })],
  ["schedules", (dir) => handleSchedulesCommand({ _: ["schedules"] }, dir)],
];

const LISTINGS: typeof SCHEDULE_LISTINGS = [
  ...SCHEDULE_LISTINGS,
  ["webhook list", (dir) => handleWebhookCommand({ _: ["webhook", "list"], "project-dir": dir })],
  ["webhook", (dir) => handleWebhookCommand({ _: ["webhook"], "project-dir": dir })],
  ["webhooks", (dir) => handleWebhooksCommand({ _: ["webhooks"] }, dir)],
];

describe("schedule and webhook listings skip the linked-login check", () => {
  const previous = new Map<string, string | undefined>();
  const originalLog = console.log;
  const originalInfo = cliLogger.info;
  let tempDirs: string[] = [];

  beforeEach(() => {
    for (const key of ENV_KEYS) previous.set(key, Deno.env.get(key));
    setQuietMode(true);
  });

  afterEach(async () => {
    restoreMockFetch();
    console.log = originalLog;
    cliLogger.info = originalInfo;
    setJsonMode(false);
    setQuietMode(false);
    __resetOperatorVeryfrontApiOriginsForTests();
    await stopEsbuild();
    for (const key of ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
    deleteHostSecret("VERYFRONT_API_TOKEN");
    _resetEnvironmentConfig();
    await Promise.all(tempDirs.map((dir) => Deno.remove(dir, { recursive: true })));
    tempDirs = [];
  });

  async function linkedProject(ids: string[] = []) {
    const projectDir = await makeTempDirWithOptions({ prefix: "vf-list-login-project-" });
    const configHome = await makeTempDirWithOptions({ prefix: "vf-list-login-config-" });
    tempDirs.push(projectDir, configHome);
    for (const key of ENV_KEYS) Deno.env.delete(key);
    Deno.env.set("XDG_CONFIG_HOME", configHome);
    Deno.env.set("VERYFRONT_PROJECT_SLUG", "linked-project");
    _resetEnvironmentConfig();
    // A rejection is remembered per process, so each case stores its own login.
    await saveToken(
      `login-${crypto.randomUUID()}`,
      createTestEnvironmentConfig({ xdgConfigHome: configHome }),
    );
    await Deno.mkdir(`${projectDir}/schedules`);
    for (const id of ids) {
      const definition = { id, schedule: "0 8 * * *", target: { kind: "task", id: "digest" } };
      await Deno.writeTextFile(
        `${projectDir}/schedules/${id}.ts`,
        `export default ${JSON.stringify(definition)};`,
      );
    }
    return projectDir;
  }

  for (const [command, list] of LISTINGS) {
    it(`\`veryfront ${command}\` lists a linked project with an expired stored login`, async () => {
      const projectDir = await linkedProject();
      const requests: string[] = [];
      installMockFetch(
        ((input: URL | Request | string, init?: RequestInit) => {
          requests.push(new Request(input, init).url);
          return Promise.resolve(new Response(null, { status: 401 }));
        }) as typeof fetch,
      );

      await list(projectDir);

      // An empty listing needs no Cloud request.
      assertEquals(requests, []);
    });
  }

  function stored(source_trigger_id: string | null, status: string) {
    return {
      id: crypto.randomUUID(),
      definition_source: "source",
      runtime_target_kind: "main_branch",
      source_trigger_id,
      status,
    };
  }

  for (
    const [mode, expectedRequests] of [
      ["local", 0],
      ["malformed response", 1],
      ["missing trigger ID", 1],
      ["repeated cursor", 2],
    ] as const
  ) {
    it(`keeps the original line for a nonempty listing with ${mode}`, async () => {
      const dir = await linkedProject(["daily"]);
      if (mode === "local") Deno.env.set("VERYFRONT_SERVICE_LAYER", "local");
      const lines: string[] = [];
      cliLogger.info = (line) => lines.push(String(line));
      let requests = 0;
      const cursor = crypto.randomUUID();
      const trigger = mode === "missing trigger ID" ? null : "daily";
      installMockFetch(
        (() => {
          requests++;
          if (requests > 2) throw new Error("Repeated cursor");
          return Promise.resolve(Response.json({
            data: [stored(trigger, mode === "malformed response" ? "unknown" : "active")],
            page_info: { next: mode === "repeated cursor" ? cursor : null },
          }));
        }) as typeof fetch,
      );
      await handleSchedulesCommand({ _: ["schedules"] }, dir);
      assertEquals(lines, ["daily -> task:digest (0 8 * * *)"]);
      assertEquals(requests, expectedRequests);
    });
  }

  for (const [command, list] of SCHEDULE_LISTINGS) {
    it(`${command} reports only failures newer than the last success and preserves JSON fields`, async () => {
      const failureAt = "2026-12-28T08:00:00Z";
      const cases = [
        {
          id: "failed",
          fields: {
            last_failure_at: failureAt,
            last_failure_code: "timeout",
            last_successful_at: "2026-12-27T08:00:00Z",
          },
          suffix: `, last failure: ${failureAt} (timeout)`,
        },
        {
          id: "never-succeeded",
          fields: {
            last_failure_at: failureAt,
            last_failure_code: "timeout",
            last_successful_at: null,
          },
          suffix: `, last failure: ${failureAt} (timeout)`,
        },
        {
          id: "recovered",
          fields: {
            last_failure_at: failureAt,
            last_failure_code: "timeout",
            last_successful_at: "2026-12-29T08:00:00Z",
          },
          suffix: "",
        },
        {
          id: "equal",
          fields: {
            last_failure_at: failureAt,
            last_failure_code: "timeout",
            last_successful_at: failureAt,
          },
          suffix: "",
        },
        {
          id: "no-failure",
          fields: { last_failure_at: null, last_failure_code: null, last_successful_at: null },
          suffix: "",
        },
        { id: "omitted", fields: {}, suffix: "" },
        {
          id: "invalid",
          fields: { last_failure_at: 123, last_failure_code: {}, last_successful_at: [] },
          suffix: "",
        },
        {
          id: "invalid-time",
          fields: { last_failure_at: "not-a-date", last_failure_code: "timeout" },
          suffix: "",
        },
        {
          id: "no-code",
          fields: { last_failure_at: failureAt },
          suffix: `, last failure: ${failureAt}`,
        },
        {
          id: "sanitize",
          fields: { last_failure_at: failureAt, last_failure_code: "upstream\nfailed" },
          suffix: `, last failure: ${failureAt} (upstream failed)`,
        },
        {
          id: "offset",
          fields: {
            last_failure_at: "2026-12-28T09:00:00+02:00",
            last_failure_code: "timeout",
            last_successful_at: failureAt,
          },
          suffix: "",
        },
      ].sort((a, b) => a.id.localeCompare(b.id));
      const dir = await linkedProject(cases.map(({ id }) => id));
      const rows = cases.map(({ id, fields }) => ({ ...stored(id, "active"), ...fields }));
      installMockFetch(
        (() =>
          Promise.resolve(
            Response.json({ data: rows, page_info: { next: null } }),
          )) as typeof fetch,
      );
      const lines: string[] = [];
      cliLogger.info = (line) => lines.push(String(line));
      await list(dir);
      assertEquals(
        lines,
        cases.map(({ id, suffix }) => `${id} -> task:digest (0 8 * * *) [stored: active${suffix}]`),
      );

      const output: string[] = [];
      setJsonMode(true);
      console.log = (line) => output.push(line);
      await list(dir);
      const { data } = JSON.parse(output[0]!);
      assertEquals(
        data.items.map((item: { storedSchedule: unknown }) => item.storedSchedule),
        rows.map((row) => {
          const fields = Object.fromEntries(
            Object.entries(row).filter(([key, value]) =>
              ["last_failure_at", "last_failure_code", "last_successful_at"].includes(key) &&
              (value === null || typeof value === "string")
            ),
          );
          return { id: row.id, status: row.status, ...fields };
        }),
      );
    });

    it(`${command} shows the timezone beside the cron only when set`, async () => {
      const dir = await linkedProject(["default-zone", "weekday"]);
      await Deno.writeTextFile(
        `${dir}/schedules/weekday.ts`,
        `export default ${
          JSON.stringify({
            id: "weekday",
            schedule: "30 8 * * 1-5",
            timezone: "Europe/Berlin",
            target: { kind: "task", id: "digest" },
          })
        };`,
      );
      installMockFetch(
        (() =>
          Promise.resolve(Response.json({
            data: [stored("default-zone", "active"), stored("weekday", "active")],
            page_info: { next: null },
          }))) as typeof fetch,
      );
      const lines: string[] = [];
      cliLogger.info = (line) => lines.push(String(line));
      await list(dir);
      assertEquals(lines, [
        "default-zone -> task:digest (0 8 * * *) [stored: active]",
        "weekday -> task:digest (30 8 * * 1-5 Europe/Berlin) [stored: active]",
      ]);
    });

    it(`${command} shows the recorded last run or never and preserves null in JSON`, async () => {
      const dir = await linkedProject(["daily", "monthly", "weekly", "yearly"]);
      const daily = stored("daily", "active");
      const monthly = stored("monthly", "active");
      const weekly = stored("weekly", "paused");
      const yearly = stored("yearly", "active");
      const stale = { state: "stale", last_run_at: "2026-12-01T08:00:00.12345Z" };
      const ignored = { state: "ignored", last_run_at: null };
      const multiline = { last_run_at: "2026-01-01\n08:00:00Z" };
      const evaluated_at = "2026-12-03T08:00:00.000Z";
      installMockFetch(
        (() =>
          Promise.resolve(Response.json({
            data: [
              { ...daily, health_status: { ...stale, evaluated_at, age_seconds: 172800 } },
              { ...monthly, health_status: { state: "unknown" } },
              { ...weekly, health_status: { ...ignored, evaluated_at, age_seconds: null } },
              { ...yearly, health_status: multiline },
            ],
            page_info: { next: null },
          }))) as typeof fetch,
      );

      const lines: string[] = [];
      cliLogger.info = (line) => lines.push(String(line));
      await list(dir);
      assertEquals(lines, [
        "daily -> task:digest (0 8 * * *) [stored: active, health: stale, last run: 2026-12-01T08:00:00.12345Z]",
        "monthly -> task:digest (0 8 * * *) [stored: active, health: unknown]",
        "weekly -> task:digest (0 8 * * *) [stored: paused, health: ignored, last run: never]",
        "yearly -> task:digest (0 8 * * *) [stored: active, last run: 2026-01-01 08:00:00Z]",
      ]);

      const output: string[] = [];
      setJsonMode(true);
      console.log = (line) => output.push(line);
      await list(dir);
      const { data } = JSON.parse(output[0]!);
      assertEquals(data.items.map((item: { storedSchedule: unknown }) => item.storedSchedule), [
        { id: daily.id, status: "active", health_status: stale },
        { id: monthly.id, status: "active", health_status: { state: "unknown" } },
        { id: weekly.id, status: "paused", health_status: ignored },
        { id: yearly.id, status: "active", health_status: multiline },
      ]);
    });

    it(`${command} shows the next run time or none and preserves null in JSON`, async () => {
      const dir = await linkedProject(["daily", "invalid", "weekly", "yearly"]);
      const daily = { ...stored("daily", "active"), next_run_at: "2026-12-29T08:00:00.000Z" };
      const weekly = { ...stored("weekly", "paused"), next_run_at: null };
      const yearly = { ...stored("yearly", "active"), next_run_at: "2027-01-01\n08:00:00Z" };
      const invalid = { ...stored("invalid", "active"), next_run_at: 123 };
      const health_status = { state: "healthy", last_run_at: null };
      installMockFetch(
        (() =>
          Promise.resolve(Response.json({
            data: [{ ...daily, health_status }, weekly, yearly, invalid],
            page_info: { next: null },
          }))) as typeof fetch,
      );

      const lines: string[] = [];
      cliLogger.info = (line) => lines.push(String(line));
      await list(dir);
      assertEquals(lines, [
        "daily -> task:digest (0 8 * * *) [stored: active, health: healthy, last run: never, next run: 2026-12-29T08:00:00.000Z]",
        "invalid -> task:digest (0 8 * * *) [stored: active]",
        "weekly -> task:digest (0 8 * * *) [stored: paused, next run: none]",
        "yearly -> task:digest (0 8 * * *) [stored: active, next run: 2027-01-01 08:00:00Z]",
      ]);

      const output: string[] = [];
      setJsonMode(true);
      console.log = (line) => output.push(line);
      await list(dir);
      const { data } = JSON.parse(output[0]!);
      assertEquals(data.items.map((item: { storedSchedule: unknown }) => item.storedSchedule), [
        { id: daily.id, status: "active", health_status, next_run_at: daily.next_run_at },
        { id: invalid.id, status: "active" },
        { id: weekly.id, status: "paused", next_run_at: null },
        { id: yearly.id, status: "active", next_run_at: yearly.next_run_at },
      ]);
    });

    it(`${command} shows the system pause reason and preserves nullable reasons in JSON`, async () => {
      const dir = await linkedProject(["invalid", "manual", "missing", "system"]);
      const invalid = { ...stored("invalid", "paused"), paused_reason: 123 };
      const manual = { ...stored("manual", "paused"), paused_reason: null };
      const missing = stored("missing", "paused");
      const system = {
        ...stored("system", "paused"),
        paused_reason: "consecutive\nfailures",
        health_status: { state: "failed" },
        next_run_at: null,
      };
      installMockFetch(
        (() =>
          Promise.resolve(Response.json({
            data: [invalid, manual, missing, system],
            page_info: { next: null },
          }))) as typeof fetch,
      );

      const lines: string[] = [];
      cliLogger.info = (line) => lines.push(String(line));
      await list(dir);
      assertEquals(lines, [
        "invalid -> task:digest (0 8 * * *) [stored: paused]",
        "manual -> task:digest (0 8 * * *) [stored: paused]",
        "missing -> task:digest (0 8 * * *) [stored: paused]",
        "system -> task:digest (0 8 * * *) [stored: paused, health: failed, next run: none, paused: consecutive failures]",
      ]);

      const output: string[] = [];
      setJsonMode(true);
      console.log = (line) => output.push(line);
      await list(dir);
      const { data } = JSON.parse(output[0]!);
      assertEquals(data.items.map((item: { storedSchedule: unknown }) => item.storedSchedule), [
        { id: invalid.id, status: "paused" },
        { id: manual.id, status: "paused", paused_reason: null },
        { id: missing.id, status: "paused" },
        {
          id: system.id,
          status: "paused",
          health_status: system.health_status,
          next_run_at: null,
          paused_reason: system.paused_reason,
        },
      ]);
    });

    it(`${command} shows timezone warnings and preserves nullable warnings in JSON`, async () => {
      const dir = await linkedProject(["invalid", "missing", "supported", "unsupported"]);
      const invalid = { ...stored("invalid", "active"), timezone_warning: 123 };
      const missing = stored("missing", "active");
      const supported = { ...stored("supported", "active"), timezone_warning: null };
      const unsupported = {
        ...stored("unsupported", "active"),
        timezone_warning: "Unsupported timezone.\nUse an IANA timezone.",
        health_status: { state: "healthy" },
        next_run_at: null,
      };
      installMockFetch(
        (() =>
          Promise.resolve(Response.json({
            data: [invalid, missing, supported, unsupported],
            page_info: { next: null },
          }))) as typeof fetch,
      );

      const lines: string[] = [];
      cliLogger.info = (line) => lines.push(String(line));
      await list(dir);
      assertEquals(lines, [
        "invalid -> task:digest (0 8 * * *) [stored: active]",
        "missing -> task:digest (0 8 * * *) [stored: active]",
        "supported -> task:digest (0 8 * * *) [stored: active]",
        "unsupported -> task:digest (0 8 * * *) [stored: active, health: healthy, next run: none, timezone warning: Unsupported timezone. Use an IANA timezone.]",
      ]);

      const output: string[] = [];
      setJsonMode(true);
      console.log = (line) => output.push(line);
      await list(dir);
      const { data } = JSON.parse(output[0]!);
      assertEquals(data.items.map((item: { storedSchedule: unknown }) => item.storedSchedule), [
        { id: invalid.id, status: "active" },
        { id: missing.id, status: "active" },
        { id: supported.id, status: "active", timezone_warning: null },
        {
          id: unsupported.id,
          status: "active",
          health_status: unsupported.health_status,
          next_run_at: null,
          timezone_warning: unsupported.timezone_warning,
        },
      ]);
    });

    for (const health_status of [null, { state: "degraded" }, "invalid", { last_run_at: 123 }]) {
      it(`${command} keeps stored status when optional health is ${JSON.stringify(health_status)}`, async () => {
        const dir = await linkedProject(["daily", "weekly"]);
        const daily = stored("daily", "active");
        const weekly = stored("weekly", "paused");
        const validHealth = { state: "healthy", last_run_at: null };
        installMockFetch(
          (() =>
            Promise.resolve(Response.json({
              data: [
                { ...daily, health_status },
                { ...weekly, health_status: validHealth },
              ],
              page_info: { next: null },
            }))) as typeof fetch,
        );
        const lines: string[] = [];
        cliLogger.info = (line) => lines.push(String(line));
        await list(dir);
        assertEquals(lines, [
          "daily -> task:digest (0 8 * * *) [stored: active]",
          "weekly -> task:digest (0 8 * * *) [stored: paused, health: healthy, last run: never]",
        ]);
        const output: string[] = [];
        setJsonMode(true);
        console.log = (line) => output.push(line);
        await list(dir);
        const { data } = JSON.parse(output[0]!);
        assertEquals(data.items.map((item: { storedSchedule: unknown }) => item.storedSchedule), [
          { id: daily.id, status: "active" },
          { id: weekly.id, status: "paused", health_status: validHealth },
        ]);
      });
    }

    it(`${command} joins stored states across pages without changing the local list`, async () => {
      const dir = await linkedProject(["daily", "local", "old", "weekly"]);
      const daily = stored("daily", "active");
      const old = stored("old", "deleting");
      const env = {
        ...stored("local", "active"),
        runtime_target_kind: "environment",
        runtime_target_environment_id: crypto.randomUUID(),
      };
      const paused = {
        ...env,
        id: crypto.randomUUID(),
        status: "paused",
        source_trigger_id: "daily",
      };
      const weekly = stored("weekly", "paused");
      const requests: string[] = [];
      installMockFetch(
        ((input: URL | Request | string, init?: RequestInit) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          requests.push(`${request.method} ${url.pathname}${url.search}`);
          return Promise.resolve(Response.json(
            url.searchParams.has("cursor")
              ? {
                data: [old, weekly, stored("daily", "deleting"), paused, {
                  ...env,
                  id: crypto.randomUUID(),
                  status: "deleting",
                }],
                page_info: { next: null },
              }
              : {
                data: [
                  daily,
                  stored("weekly", "deleting"),
                  env,
                  {
                    ...stored("local", "active"),
                    definition_source: "manual",
                    source_trigger_id: null,
                  },
                  stored("remote", "active"),
                ],
                page_info: { next: daily.id },
              },
          ));
        }) as typeof fetch,
      );
      const output: string[] = [];
      setJsonMode(true);
      console.log = (line) => output.push(line);
      await list(dir);
      const { data } = JSON.parse(output[0]!);
      assertEquals(
        data.items.map((
          item: { id: string; storedSchedule?: unknown },
        ) => [item.id, item.storedSchedule]),
        [
          ["daily", { id: daily.id, status: "active" }],
          ["local", null],
          ["old", { id: old.id, status: "deleting" }],
          ["weekly", { id: weekly.id, status: "paused" }],
        ],
      );
      assertEquals(data.items[0].environmentSchedules, [{
        id: paused.id,
        status: "paused",
        runtime_target_environment_id: env.runtime_target_environment_id,
      }]);
      assertEquals(data.items[1].environmentSchedules, [{
        id: env.id,
        status: "active",
        runtime_target_environment_id: env.runtime_target_environment_id,
      }]);
      assertEquals(data.errors, []);
      assertEquals(requests, [
        "GET /projects/linked-project/schedules?limit=200",
        `GET /projects/linked-project/schedules?limit=200&cursor=${daily.id}`,
      ]);

      setJsonMode(false);
      const lines: string[] = [];
      cliLogger.info = (line) => lines.push(String(line));
      await list(dir);
      assertEquals(lines, [
        `daily -> task:digest (0 8 * * *) [stored: active] [environment ${env.runtime_target_environment_id}: paused]`,
        `local -> task:digest (0 8 * * *) [environment ${env.runtime_target_environment_id}: active]`,
        "old -> task:digest (0 8 * * *) [stored: deleting]",
        "weekly -> task:digest (0 8 * * *) [stored: paused]",
      ]);
    });

    for (const status of [401, 503]) {
      it(`${command} keeps local definitions when Cloud returns ${status}`, async () => {
        const dir = await linkedProject(["daily"]);
        let requests = 0;
        installMockFetch(
          (() => {
            requests++;
            if (status === 503 && requests === 1) {
              return Promise.resolve(Response.json({
                data: [stored("daily", "active")],
                page_info: { next: crypto.randomUUID() },
              }));
            }
            return Promise.resolve(new Response(null, { status }));
          }) as typeof fetch,
        );
        const output: string[] = [];
        setJsonMode(true);
        console.log = (line) => output.push(line);
        await list(dir);
        const { data } = JSON.parse(output[0]!);
        assertEquals(data.items.length, 1);
        assertEquals(data.items[0].id, "daily");
        assertEquals("storedSchedule" in data.items[0], false);
        assertEquals(data.errors, []);
        assertEquals(requests, status === 401 ? 1 : 2);
      });
    }
  }
});
