import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseCliArgs } from "#cli/shared/args";
import { INTEGRATION_SUBCOMMANDS, parseIntegrationArgs } from "./command.ts";
import type { IntegrationClient } from "veryfront/integrations";
import { setJsonMode } from "../../shared/json-output.ts";
import { handleIntegrationCommand } from "./handler.ts";

describe("integration list category filter", () => {
  it("accepts a category matching a command name before the command", () => {
    const args = parseCliArgs(["--category", "deploy", "integration", "list"]);
    assertEquals(args._, ["integration", "list"]);
    assertEquals(args.category, "deploy");
  });

  it("rejects missing and malformed category names", () => {
    for (const value of ["", "Communication", "dev_tools", "a,b", "two words"]) {
      assertEquals(
        parseIntegrationArgs(parseCliArgs(["integration", "list", "--category", value])).success,
        false,
      );
    }
    assertEquals(
      parseIntegrationArgs(parseCliArgs(["integration", "list", "--category"])).success,
      false,
    );
  });

  for (const operation of INTEGRATION_SUBCOMMANDS) {
    if (operation === "list") continue;
    it(`rejects --category on integration ${operation} before project lookup`, async () => {
      const target = operation === "call" ? "github__read" : "github";
      const args = parseCliArgs(["integration", operation, target, "--category", "communication"]);
      await assertRejects(
        () =>
          handleIntegrationCommand(args, {
            resolveConfig: () => {
              throw new Error("unexpected project lookup");
            },
          }),
        Error,
        "--category is not supported by this integration operation",
      );
    });
  }
});

describe("integration empty listing output", () => {
  const cases = [
    { command: "list", flags: [], message: "No integrations found." },
    { command: "list", flags: ["--search", "zzz"], message: "No integrations match --search zzz." },
    {
      command: "list",
      flags: ["--category", "zzz"],
      message: "No integrations match --category zzz.",
    },
    {
      command: "list",
      flags: ["--search", "zzz", "--category", "zzz"],
      message: "No integrations match --search zzz --category zzz.",
    },
    { command: "tools", flags: [], message: "No tools found." },
    { command: "tools", flags: ["--search", "zzz"], message: "No tools match --search zzz." },
    { command: "tools", flags: ["--kind", "write"], message: "No tools match --kind write." },
    { command: "tools", flags: ["--kind", "read"], message: "No tools match --kind read." },
    {
      command: "tools",
      flags: ["--search", "zzz", "--kind", "write"],
      message: "No tools match --search zzz --kind write.",
    },
    {
      command: "list",
      flags: ["--search", "two\nwords"],
      message: "No integrations match --search two words.",
    },
  ];
  for (const { command, flags, message } of cases) {
    for (const json of [false, true]) {
      it(`renders ${command} ${flags.join(" ")} (json=${json})`, async () => {
        const output: string[] = [];
        const prior = console.log;
        console.log = (value) => output.push(String(value));
        setJsonMode(json);
        try {
          await handleIntegrationCommand(
            parseCliArgs([
              "integration",
              command,
              ...(command === "tools" ? ["github"] : []),
              ...flags,
            ]),
            {
              resolveConfig: () =>
                Promise.resolve({
                  apiUrl: "https://api.example.test",
                  apiToken: "synthetic-token",
                  projectSlug: "example",
                }),
              createClient: () =>
                Promise.resolve({
                  listIntegrations: async function* () {},
                  listTools: async function* () {},
                  getIntegration: () => Promise.resolve({ tools: [] }),
                } as unknown as IntegrationClient),
              registerSignals: () => () => {},
            },
          );
          const data = command === "list" ? { integrations: [] } : { tools: [] };
          assertEquals(
            output,
            json
              ? [JSON.stringify({ success: true, command: "integration", data }, null, 2)]
              : [message],
          );
        } finally {
          console.log = prior;
          setJsonMode(false);
        }
      });
    }
  }
});

describe("integration category suggestions", () => {
  for (const cancelled of [false, true]) {
    it(`preserves the empty result on hint failure unless cancelled (${cancelled})`, async () => {
      const output: string[] = [];
      const prior = console.log;
      console.log = (value) => output.push(String(value));
      let interrupt: () => void = () => {};
      try {
        const run = () =>
          handleIntegrationCommand(
            parseCliArgs(["integration", "list", "--category", "unknown"]),
            {
              resolveConfig: () =>
                Promise.resolve({
                  apiUrl: "https://api.example.test",
                  apiToken: "synthetic-token",
                  projectSlug: "example",
                }),
              createClient: () =>
                Promise.resolve({
                  listIntegrations: async function* (options = {}) {
                    if ("category" in options) return;
                    yield { name: "example", category: "communication" };
                    if (cancelled) interrupt();
                    throw new Error("catalog unavailable");
                  },
                } as unknown as IntegrationClient),
              registerSignals: (callback) => {
                interrupt = () => callback("SIGINT");
                return () => {};
              },
            },
          );
        if (cancelled) await assertRejects(run);
        else await run();
        assertEquals(output, ["No integrations match --category unknown."]);
      } finally {
        console.log = prior;
      }
    });
  }

  for (const json of [false, true]) {
    for (const search of [undefined, "zzz"]) {
      it(`lists sorted distinct unfiltered categories on a miss (json=${json}, search=${search})`, async () => {
        const output: string[] = [];
        const calls: unknown[] = [];
        const prior = console.log;
        console.log = (value) => output.push(String(value));
        setJsonMode(json);
        try {
          await handleIntegrationCommand(
            parseCliArgs([
              "integration",
              "list",
              "--category",
              "unknown",
              ...(search ? ["--search", search] : []),
            ]),
            {
              resolveConfig: () =>
                Promise.resolve({
                  apiUrl: "https://api.example.test",
                  apiToken: "synthetic-token",
                  projectSlug: "example",
                }),
              createClient: () =>
                Promise.resolve({
                  listIntegrations: async function* (options = {}) {
                    calls.push(options);
                    if ("category" in options || "search" in options) return;
                    for (const category of ["development", "communication", "development", ""]) {
                      yield { name: "example", description: "Example", category };
                    }
                  },
                } as unknown as IntegrationClient),
              registerSignals: () => () => {},
            },
          );
          assertEquals(
            output,
            json
              ? [
                JSON.stringify(
                  { success: true, command: "integration", data: { integrations: [] } },
                  null,
                  2,
                ),
              ]
              : [
                `No integrations match ${search ? "--search zzz " : ""}--category unknown.`,
                "Available categories: communication, development.",
              ],
          );
          assertEquals(calls, [
            { search, category: "unknown" },
            ...(json ? [] : [{}]),
          ]);
        } finally {
          console.log = prior;
          setJsonMode(false);
        }
      });
    }
  }
});
