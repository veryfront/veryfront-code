import "#veryfront/schemas/_test-setup.ts";
/**
 * The environment that page data functions read in the project's own worker
 * (`WORKER_ISOLATION_DATA`).
 *
 * @module tests/integration/data/isolated-data-environment
 */

import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { markProjectEnvUnavailable } from "#veryfront/platform/compat/process/project-env-contract.ts";
import {
  getProjectEnvSnapshot,
  runWithTrustedProjectEnv,
} from "#veryfront/server/project-env/storage.ts";
import type { Logger } from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { withTestContext } from "../../_helpers/context.ts";

const FLAGS = ["WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_DATA", "WORKER_ISOLATION_PROCESS"];
const SERVER_VARIABLE = "ISOLATED_DATA_TEST_SERVER_VALUE";

const page = (kind: string, value: string, setup = "") =>
  `${setup}
export async function ${kind}() { return { props: { value: JSON.stringify(${value}) } }; }
export default function Page({ value }) { return <pre>{value}</pre>; }
`;

const LISTINGS = `{
  keys: Object.keys(process.env).sort(),
  spread: { ...process.env },
  deno: Deno.env.toObject(),
  has: ["GREETING" in process.env, "${SERVER_VARIABLE}" in process.env, Deno.env.has("PATH")],
  read: [process.env.GREETING, Deno.env.get("GREETING")],
  unknown: [process.env.${SERVER_VARIABLE}, process.env.PATH, Deno.env.get("HOME")].map(String),
}`;

const PAGES: Record<string, string> = {
  "pages/server.tsx": page("getServerData", LISTINGS),
  "pages/static.tsx": page("getStaticData", LISTINGS),
  "pages/top.tsx": page(
    "getServerData",
    "[atTop, imported, process.env.GREETING]",
    `import { imported } from "../lib/greeting.ts";\nconst atTop = process.env.GREETING;`,
  ),
  "pages/later.tsx": page(
    "getServerData",
    "await readLater()",
    `const wait = () => new Promise((done) => setTimeout(done, 40));
async function* parts() { yield process.env.GREETING; await wait(); yield process.env.GREETING; }
async function readLater() {
  const seen = [process.env.GREETING];
  await wait();
  seen.push(process.env.GREETING);
  await new Promise((done) => setTimeout(() => { seen.push(process.env.GREETING); done(); }, 20));
  for await (const part of parts()) seen.push(part);
  const stream = new ReadableStream({
    async pull(controller) { await wait(); controller.enqueue(process.env.GREETING); controller.close(); },
  });
  for await (const part of stream) seen.push(part);
  return seen;
}`,
  ),
  "pages/write.tsx": page(
    "getServerData",
    "write()",
    `function write() {
  const before = [process.env.GREETING, String(process.env.ADDED)];
  process.env.GREETING = "changed";
  process.env.ADDED = "added";
  Deno.env.set("${SERVER_VARIABLE}", "changed");
  return [before, process.env.GREETING, process.env.ADDED];
}`,
  ),
  "pages/print.tsx": page(
    "getServerData",
    "print()",
    `import "../lib/print.ts";
const secret = { password: process.env.SECRET };
console.log("top", secret);
function print() {
  console.log("log", secret);
  console.info("info", secret);
  console.warn("warn", secret);
  console.error("error", secret);
  console.debug("debug", secret);
  console.dir(secret, { depth: 1 });
  console.dirxml(secret);
  console.table([process.env.GREETING]);
  console.trace(process.env.GREETING);
  setTimeout(() => console.log("late", process.env.GREETING), 50);
  return "printed";
}`,
  ),
  "lib/print.ts": `console.log("imported", { password: process.env.SECRET });`,
  "pages/pid.tsx": page("getServerData", "Deno.pid"),
  "lib/greeting.ts": `export const imported = process.env.GREETING;`,
};

interface LogLine {
  level: string;
  message: string;
  fields: Record<string, unknown>;
}

/** Runs `run` as a request of `projectId`, whose log lines go to `lines`. */
function asRequestOf<T>(projectId: string, lines: LogLine[], run: () => Promise<T>): Promise<T> {
  const createLogger = (fields: Record<string, unknown>): Logger => {
    const write = (level: string) => (message: string) => {
      lines.push({ level, message, fields });
    };
    return {
      debug: write("debug"),
      info: write("info"),
      warn: write("warn"),
      error: write("error"),
      time: (_label, fn) => fn(),
      child: (context) => createLogger({ ...fields, ...context }),
      component: () => createLogger(fields),
    };
  };
  const logger = createLogger({ project_id: projectId });
  return runWithRequestContext({ requestId: crypto.randomUUID(), projectId, logger }, run);
}

/** What a page's data function returns with `env` as the project's environment. */
async function read(
  projectDir: string,
  slug: string,
  env: Record<string, string>,
  prepare = () => {},
): Promise<unknown> {
  const url = new URL(`http://localhost/${slug}`);
  const html = await runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () =>
      runWithTrustedProjectEnv(env, {}, async () => {
        prepare();
        const renderer = await createRenderer({ projectDir, mode: "production" });
        const result = await renderer.renderPage(slug, {
          url,
          request: new Request(url),
          skipCacheCheck: true,
          skipCachePersist: true,
        });
        return result.html;
      }),
  );
  const text = /<pre>(.*?)<\/pre>/s.exec(html)?.[1];
  if (text === undefined) throw new Error(`The page shows no value: ${html}`);
  return JSON.parse(text.replaceAll("&quot;", '"'));
}

async function setFlags(flags: readonly string[]): Promise<void> {
  for (const flag of FLAGS) {
    if (flags.includes(flag)) Deno.env.set(flag, "1");
    else Deno.env.delete(flag);
  }
  // The flags are read once per pool.
  await __resetPoolForTests();
}

describe("the environment of page data in the project's own worker", () => {
  afterEach(async () => {
    Deno.env.delete(SERVER_VARIABLE);
    await setFlags([]);
  });

  async function inProject(
    flags: readonly string[],
    run: (projectDir: string) => Promise<void>,
  ): Promise<void> {
    Deno.env.set(SERVER_VARIABLE, "server");
    await setFlags(flags);
    await withTestContext("isolated-data-environment", async ({ projectDir }) => {
      for (const [path, source] of Object.entries(PAGES)) {
        await mkdir(dirname(join(projectDir, path)), { recursive: true });
        await writeTextFile(join(projectDir, path), source);
      }
      await run(projectDir);
    });
  }

  for (const [place, flags] of [["worker", FLAGS.slice(0, 2)], ["process", FLAGS]] as const) {
    it(`holds the project's values and no others (${place})`, async () => {
      await inProject(flags, async (projectDir) => {
        const env = { GREETING: "hello", OTHER: "value" };
        assertEquals(await read(projectDir, "pid", env) === Deno.pid, place === "worker");
        for (const slug of ["server", "static"]) {
          const seen = await read(projectDir, slug, { ...env, VERYFRONT_API_TOKEN: "test-token" });
          assertEquals(seen, {
            keys: ["GREETING", "OTHER"],
            spread: env,
            deno: env,
            has: [true, false, false],
            read: ["hello", "hello"],
            unknown: ["undefined", "undefined", "undefined"],
          }, slug);
        }
      });
    });

    it(`keeps the values of simultaneous requests apart (${place})`, async () => {
      await inProject(flags, async (projectDir) => {
        const greetings = ["one", "two", "three", "one"];
        const seen = await Promise.all(
          greetings.map((GREETING) => read(projectDir, "later", { GREETING })),
        );
        assertEquals(seen, greetings.map((greeting) => Array(6).fill(greeting)));
      });
    });

    it(`does not share what a module read when it loaded (${place})`, async () => {
      await inProject(flags, async (projectDir) => {
        for (const GREETING of ["one", "two", "one"]) {
          assertEquals(await read(projectDir, "top", { GREETING }), Array(3).fill(GREETING));
        }
      });
    });

    it(`puts what a data function prints in its project's log (${place})`, async () => {
      await inProject(flags, async (projectDir) => {
        const names = ["one", "two"];
        const logs = names.map((): LogLine[] => []);
        await Promise.all(names.map((GREETING, index) =>
          asRequestOf(
            GREETING,
            logs[index]!,
            () => read(projectDir, "print", { GREETING, SECRET: `secret ${GREETING}` }),
          )
        ));
        // One line is printed after the result.
        await waitFor(() =>
          names.every((name, index) =>
            logs[index]!.some(({ message }) => message === `late ${name}`)
          )
        );
        for (const [index, lines] of logs.entries()) {
          const printed = lines.filter(({ fields }) => fields.event_kind === "route_console");
          const text = printed.map(({ level, message }) => `${level}: ${message}`).join("\n");
          for (const word of ["imported", "top", "log", "info", "late"]) {
            assertStringIncludes(text, `info: ${word}`);
          }
          for (const level of ["warn", "error"]) assertStringIncludes(text, `${level}: ${level}`);
          assertStringIncludes(text, "info: debug");
          assertEquals(printed.length, 12, text);
          assertEquals(text.includes("secret"), false, text);
          assertEquals(text.includes(names[1 - index]!), false, text);
          assertEquals(
            new Set(printed.map(({ fields }) => fields.project_id)),
            new Set([names[index]]),
          );
        }
      });
    });

    it(`does not run without knowing the environment (${place})`, async () => {
      await inProject(flags, async (projectDir) => {
        // More often than failures may repeat before a project's data is refused.
        for (let count = 0; count < 6; count++) {
          const error = await assertRejects(() =>
            read(projectDir, "later", {}, () => markProjectEnvUnavailable(getProjectEnvSnapshot()!))
          );
          assertStringIncludes(String(error), "project environment is unavailable");
        }
        const seen = await read(projectDir, "later", { GREETING: "a" }) as string[];
        assertEquals([...new Set(seen)], ["a"]);
      });
    });

    it(`forgets what a data function writes (${place})`, async () => {
      await inProject(flags, async (projectDir) => {
        for (let visit = 0; visit < 2; visit++) {
          assertEquals(await read(projectDir, "write", { GREETING: "hello" }), [
            ["hello", "undefined"],
            "changed",
            "added",
          ]);
        }
        assertEquals(
          await read(projectDir, "later", { GREETING: "hello" }),
          Array(6).fill("hello"),
        );
        assertEquals(Deno.env.get(SERVER_VARIABLE), "server");
        assertEquals(Deno.env.get("ADDED"), undefined);
      });
    });
  }
});
