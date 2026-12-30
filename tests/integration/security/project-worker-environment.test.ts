import "#veryfront/schemas/_test-setup.ts";
/**
 * The environment that API routes and data functions read in a project worker
 * which serves requests with different environments.
 *
 * @module tests/integration/security/project-worker-environment
 */

import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { __resetPoolForTests, getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import type { WorkerRequest } from "#veryfront/security/sandbox/worker-types.ts";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { computeHash } from "#veryfront/utils";
import type { Logger } from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";

const FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_API",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_PROCESS",
];
const SERVER_VARIABLE = "PROJECT_WORKER_TEST_SERVER_VALUE";

const SOURCE = `
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const attempt = (run) => { try { return run() ?? "none"; } catch (error) { return error.name; } };
const atTop = attempt(() => process.env.GREETING);
const read = () => attempt(() => process.env.GREETING);
async function look() {
  const seen = [atTop, read(), attempt(() => Deno.env.get("GREETING"))];
  await wait(20);
  seen.push(read());
  await new Promise((done) => setTimeout(() => { seen.push(read()); done(); }, 20));
  process.env.WRITTEN = read();
  await wait(20);
  return {
    values: [...new Set(seen)],
    written: process.env.WRITTEN,
    keys: Object.keys(process.env).sort(),
    hidden: ["${SERVER_VARIABLE}", "PATH", "VERYFRONT_API_TOKEN", "VERYFRONT_API_TOKEN_FILE"]
      .map((name) => attempt(() => process.env[name])),
  };
}
export async function getServerData() { return { props: await look() }; }
export async function GET(first, second) {
  const env = (second ?? first).env;
  return Response.json({ ...await look(), context: Object.keys(env).sort() });
}`;

/** Reads its values only while the response is sent. */
const STREAM_SOURCE = `
export function GET() {
  let part = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      await new Promise((done) => setTimeout(done, 20));
      if (part++ === 3) return controller.close();
      controller.enqueue(new TextEncoder().encode(process.env.GREETING + ";"));
    },
  }));
}`;

/** Has a method only in an environment that names it. */
const METHODS_SOURCE = `
const answer = () => new Response("ok");
export const GET = answer;
export const POST = process.env.ALLOWS_POST ? answer : undefined;`;

/** Prints when it loads, while it answers and after that. */
const PRINT_SOURCE = `
const secret = { password: process.env.SECRET };
console.log("top", process.env.GREETING, secret);
function print() {
  console.table([process.env.GREETING]);
  console.debug("answer", process.env.GREETING, secret);
  setTimeout(() => console.log("late", process.env.GREETING), 20);
}
export function getServerData() { print(); return { props: {} }; }
export function GET() { print(); return Response.json({}); }`;

type Kind =
  | "fetch-data"
  | "execute-app-route"
  | "execute-pages-route"
  | "inspect-api-route-methods";

/** The sources come with the requests, so the directory need not exist. */
const PROJECT_DIR = "/test/project-worker-environment";
let requests = 0;

async function createRequest(
  type: Kind,
  source: string,
  projectEnv: Record<string, string> | undefined,
): Promise<WorkerRequest> {
  const url = "http://localhost/look";
  const request = { url, method: "GET", headers: [], body: null };
  const common = {
    id: `environment-${requests++}`,
    module: { source, sha256: await computeHash(source) },
    modulePath: `${PROJECT_DIR}/look.ts`,
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" } as const,
    ...(projectEnv && { projectEnv }),
  };
  const route = { ...common, projectDir: PROJECT_DIR, applicationIdentity: null, method: "GET" };
  switch (type) {
    case "fetch-data":
      return {
        ...common,
        type,
        select: "server-preferred",
        context: { params: {}, query: "", request, url, applicationIdentity: null },
      };
    case "execute-app-route":
      return { ...route, type, request, params: {} };
    case "execute-pages-route":
      return { ...route, type, context: { ...request, params: {}, cookies: {} } };
    case "inspect-api-route-methods":
      return { ...common, type, projectDir: PROJECT_DIR };
  }
}

/** The answer of the one worker that all requests share. */
async function answer(
  type: Kind,
  source: string,
  projectEnv?: Record<string, string>,
  worker = "shared",
): Promise<Record<string, unknown> | string | readonly string[]> {
  const response = await getWorkerPool().execute(
    worker,
    [PROJECT_DIR],
    await createRequest(type, source, projectEnv),
  );
  if (response.type === "data-result") return response.result.props as Record<string, unknown>;
  if (response.type === "api-route-methods") return response.methods;
  if (response.type === "result") {
    const body = new TextDecoder().decode(response.response.body as Uint8Array<ArrayBuffer>);
    return JSON.parse(body);
  }
  if (response.type === "route-stream") return await new Response(response.response.body).text();
  throw new Error(`Unexpected answer: ${JSON.stringify(response)}`);
}

/** A logger that adds the lines of project code to `lines`. */
function collectPrinted(lines: string[], isPrinted = false): Logger {
  const write = (level: string) => (message: string) => {
    if (isPrinted) lines.push(`${level}: ${message}`);
  };
  return {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
    time: (_label, fn) => fn(),
    child: (fields) => collectPrinted(lines, isPrinted || fields?.event_kind === "route_console"),
    component: () => collectPrinted(lines, isPrinted),
  };
}

async function setFlags(flags: readonly string[]): Promise<void> {
  for (const flag of FLAGS) {
    if (flags.includes(flag)) Deno.env.set(flag, "1");
    else Deno.env.delete(flag);
  }
  // The flags are read once per pool.
  await __resetPoolForTests();
}

describe("the environment of requests that share a project worker", () => {
  afterEach(async () => {
    Deno.env.delete(SERVER_VARIABLE);
    await setFlags([]);
  });

  for (const [place, flags] of [["worker", FLAGS.slice(0, 3)], ["process", FLAGS]] as const) {
    const LOOKS = ["fetch-data", "execute-app-route", "execute-pages-route"] as const;

    it(`is each request's own (${place})`, async () => {
      Deno.env.set(SERVER_VARIABLE, "server");
      await setFlags(flags);
      const greetings = ["one", "two", "three", "one", "two"];
      const looks = greetings.flatMap((greeting) => LOOKS.map((type) => ({ greeting, type })));
      const seen = await Promise.all(
        looks.map(({ greeting, type }) =>
          answer(type, SOURCE, {
            GREETING: greeting,
            VERYFRONT_API_TOKEN: "test-token",
            VERYFRONT_API_TOKEN_FILE: "/test/token",
          })
        ),
      );
      assertEquals(
        seen,
        looks.map(({ greeting, type }) => ({
          values: [greeting],
          written: greeting,
          keys: ["GREETING", "WRITTEN"],
          hidden: ["none", "none", "none", "none"],
          // A route's context stays as it is.
          ...(type !== "fetch-data" && {
            context: ["GREETING", "VERYFRONT_API_TOKEN", "VERYFRONT_API_TOKEN_FILE"],
          }),
        })),
      );
      assertEquals(Deno.env.get("WRITTEN"), undefined);
    });

    it(`tells an empty environment from none (${place})`, async () => {
      await setFlags(flags);
      const source = SOURCE.replace("  process.env.WRITTEN = read();\n", "")
        .replace("Object.keys(process.env).sort()", "attempt(() => Object.keys(process.env))")
        .replace("written: process.env.WRITTEN,", "");
      for (const type of LOOKS) {
        for (
          const [env, value, keys] of [
            [undefined, "NotCapable", "NotCapable"],
            [{}, "none", []],
            [{ GREETING: "one" }, "one", ["GREETING"]],
            [undefined, "NotCapable", "NotCapable"],
          ] as const
        ) {
          const seen = await answer(type, source, env) as Record<string, unknown>;
          assertEquals([seen.values, seen.keys], [[value], keys], type);
        }
      }
    });

    it(`stays the request's while its response streams (${place})`, async () => {
      await setFlags(flags);
      const greetings = ["one", "two", "three"];
      const seen = await Promise.all(greetings.flatMap((GREETING) => [
        answer("execute-app-route", STREAM_SOURCE, { GREETING }),
        answer("execute-pages-route", STREAM_SOURCE, { GREETING }),
      ]));
      assertEquals(
        seen,
        greetings.flatMap((greeting) => Array(2).fill(`${greeting};`.repeat(3))),
      );
    });

    it(`is printed only to the log of its own request (${place})`, async () => {
      await setFlags(flags);
      for (const type of [...LOOKS, "inspect-api-route-methods"] as const) {
        const answers = type !== "inspect-api-route-methods";
        // A worker loads the same source once for each environment.
        const source = `${PRINT_SOURCE} // ${type}`;
        const logs = await Promise.all(["one", "two"].map(async (GREETING) => {
          const lines: string[] = [];
          await runWithRequestContext(
            { requestId: GREETING, projectId: GREETING, logger: collectPrinted(lines) },
            () => answer(type, source, { GREETING, SECRET: `secret ${GREETING}` }),
          );
          if (answers) await waitFor(() => lines.some((line) => line.includes("late")));
          return lines;
        }));
        const expected = ["one", "two"].map((greeting) => [
          `info: top ${greeting} {"password":[REDACTED]}`,
          ...(answers
            ? [
              `info: ["${greeting}"]`,
              `info: answer ${greeting} {"password":[REDACTED]}`,
              `info: late ${greeting}`,
            ]
            : []),
        ]);
        assertEquals(logs, expected, type);
      }
    });

    it(`leaves room for errors when workers print debug output (${place})`, async () => {
      await setFlags(flags);
      const lines: string[] = [];
      const source = `
export function GET() {
  for (let line = 0; line < 200; line++) console.debug("debug", line);
  console.error("failed");
  return Response.json({});
}`;
      const projectId = `busy-${place}`;
      await runWithRequestContext(
        { requestId: projectId, projectId, logger: collectPrinted(lines) },
        async () => {
          for (const worker of ["first", "second"]) {
            await answer("execute-app-route", source, {}, worker);
          }
        },
      );
      assertEquals(lines.length, 52);
      assertEquals(lines.filter((line) => line === "error: failed").length, 2);
    });

    it(`decides which methods a route has (${place})`, async () => {
      await setFlags(flags);
      const type = "inspect-api-route-methods";
      assertEquals(await answer(type, METHODS_SOURCE, { ALLOWS_POST: "1" }), [
        "GET",
        "HEAD",
        "POST",
        "OPTIONS",
      ]);
      assertEquals(await answer(type, METHODS_SOURCE, {}), ["GET", "HEAD", "OPTIONS"]);
    });
  }
});
