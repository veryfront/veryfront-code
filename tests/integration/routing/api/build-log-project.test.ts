// @veryfront-test runtime-guarded-deno
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "#veryfront/compat/path";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { runWithRequestContext as runWithFiles } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { prepareHandlerModule } from "#veryfront/routing/api/module-loader/loader.ts";
import {
  __subscribeLogRecordEmitter,
  type LogEntry,
  serverLogger,
} from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { stop } from "veryfront/extensions/bundler";

const ROUTE = "app/api/value/route.ts";
const WORKS = `import { value } from "@/lib/value";
export function GET() { return new Response(value); }`;

/** Build the route of `project` as a request of that project does. */
function build(project: string, value: string): Promise<unknown> {
  const projectDir = `/virtual/${project}`;
  const adapter = createMockAdapter();
  adapter.fs.files.set(join(projectDir, ROUTE), WORKS);
  adapter.fs.files.set(join(projectDir, "lib/value.ts"), value);
  return runWithRequestContext(
    { logger: serverLogger.child({ project_id: project }), requestId: project, projectId: project },
    () =>
      runWithFiles({ projectSlug: project, token: "token" }, () =>
        prepareHandlerModule({
          projectDir,
          modulePath: join(projectDir, ROUTE),
          adapter,
          config: undefined,
        })),
  );
}

const fine = `export const value = "fine";`;
const failing = (name: string) => `export const ${name} = eval("1");`;

/** The errors that `run` logs, as the project they carry and the file they name. */
async function errorsOf(run: () => Promise<void>): Promise<string[]> {
  const entries: LogEntry[] = [];
  const unsubscribe = __subscribeLogRecordEmitter((entry) => entries.push(entry));
  try {
    // The next build starts the build tool.
    await stop();
    await run();
  } finally {
    unsubscribe();
  }
  return entries.filter((entry) => entry.level === "error")
    .map((entry) => String(entry.project_id));
}

describe("integration/routing/api build log lines", () => {
  it("carry the project that is built when another project started the build tool", async () => {
    const projects = await errorsOf(async () => {
      await build("first", fine);
      await assertRejects(() => build("second", failing("value")));
    });
    assertEquals([...new Set(projects)], ["second"]);
  });

  it("carry the project that is built when two projects build at the same time", async () => {
    const projects = await errorsOf(async () => {
      const [first, second] = await Promise.allSettled([
        build("first", fine),
        build("second", failing("value")),
      ]);
      assertEquals([first.status, second.status], ["fulfilled", "rejected"]);
    });
    assertEquals([...new Set(projects)], ["second"]);
  });
});
