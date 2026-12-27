/**
 * Contract test for the generated-artifact guard.
 *
 * `generate:manifests:check` runs inside `typecheck`, so it is what stops a
 * stale committed bundle from merging. It only does that for generators it
 * actually invokes: two of them drifted out of the check for long enough that
 * `bridge-bundle.generated.ts` and `rsc-bundles.generated.ts` could go stale
 * silently. Adding a seventh generator and forgetting its `--check` would
 * reopen the same hole, so assert the two task lists agree.
 *
 * This checks the wiring rather than the bundling. Running the generators for
 * real costs an esbuild pass each, and `generate:manifests:check` already
 * proves they work on every PR.
 *
 * `generate` runs through the run-generate.ts orchestrator, so the
 * generate-side script list includes its UNITS table and the serial
 * prerequisites in the task string. The check side is parsed out of the task
 * chain, so any generator added without a `--check` counterpart fails here.
 */

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { fromFileUrl, join } from "#std/path";
import { UNITS } from "./run-generate.ts";

type Tasks = Record<string, string>;

// Resolved from this module rather than the process cwd — see
// scripts/lint/audit-cwd-relative-test-reads.ts for why a cwd-relative repo
// read from a test is only correct until an unrelated test chdirs beside it.
const denoJson = JSON.parse(
  await Deno.readTextFile(new URL("../../deno.json", import.meta.url)),
) as {
  tasks: Tasks;
};
const tasks = denoJson.tasks;

/** Inline `deno task <name>` references so both chains can be compared whole. */
function expandTask(name: string, seen = new Set<string>()): string {
  if (seen.has(name)) return "";
  seen.add(name);

  const body = tasks[name] ?? "";
  return body.replace(
    /deno task ([\w:-]+)/g,
    (_match, referenced: string) => expandTask(referenced, seen),
  );
}

/** Every script the command runs, paired with whether it was passed --check. */
function scriptInvocations(command: string): Map<string, boolean> {
  const found = new Map<string, boolean>();

  for (const segment of command.split("&&")) {
    const script = segment.match(/([\w./-]+\.ts)/)?.[1];
    if (!script) continue;
    found.set(script, segment.includes("--check"));
  }

  return found;
}

const generators = scriptInvocations(expandTask("generate"));
// The orchestrator delegates to UNITS rather than writing an artifact itself.
generators.delete("scripts/build/run-generate.ts");
for (const unit of UNITS) {
  for (const argv of unit.commands) {
    const script = argv.find((arg) => arg.endsWith(".ts"));
    if (script !== undefined) generators.set(script, argv.includes("--check"));
  }
}
const checks = scriptInvocations(expandTask("generate:manifests:check"));

async function runTemplateManifestGenerator(
  root: string,
  args: string[],
): Promise<Deno.CommandOutput> {
  return await new Deno.Command("bash", {
    args: [
      "-c",
      'exec "$1" run -A "--config=$2" "$3" "${@:4}"',
      "template-manifest-generator",
      Deno.execPath(),
      fromFileUrl(new URL("../test.deno.json", import.meta.url)),
      fromFileUrl(new URL("./generate-templates-manifest.ts", import.meta.url)),
      ...args,
      "--root",
      root,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
}

async function createTemplateManifestFixture(): Promise<string> {
  const root = await Deno.makeTempDir({
    prefix: "veryfront-template-manifest-",
  });
  for (
    const path of [
      "templates/files/example",
      "templates/integrations",
      "templates/auth/_base/files",
      "templates/auth/oidc/files",
      "templates/ai-rules",
    ]
  ) {
    await Deno.mkdir(join(root, path), { recursive: true });
  }
  await Deno.writeTextFile(
    join(root, "templates/files/example/index.ts"),
    "export const example = true;\n",
  );
  await Deno.writeTextFile(
    join(root, "templates/auth/_base/files/_env.auth.example"),
    "BASE_ENV=<VALUE>\n",
  );
  await Deno.writeTextFile(
    join(root, "templates/auth/_base/files/AUTH_SETUP.md"),
    "base setup\n",
  );
  await Deno.writeTextFile(
    join(root, "templates/auth/oidc/files/AUTH_PROVIDER_SETUP.md"),
    "provider setup\n",
  );

  const generated = await runTemplateManifestGenerator(root, []);
  assertEquals(
    generated.code,
    0,
    new TextDecoder().decode(generated.stderr),
  );
  return root;
}

async function createInvalidAuthManifestFixture(
  invalidPath: string,
): Promise<string> {
  const root = await createTemplateManifestFixture();
  await Deno.mkdir(join(root, invalidPath, "files"), { recursive: true });
  await Deno.writeTextFile(
    join(root, invalidPath, "files", "AUTH_SETUP.md"),
    "invalid auth file\n",
  );
  return root;
}

function changeGzipOsByte(source: string): string {
  const encoded = source.match(/"([A-Za-z0-9+/=]+)"/)?.[1];
  assert(
    encoded !== undefined,
    "generated manifest must contain base64 gzip data",
  );
  const binary = atob(encoded);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  assert(bytes.length > 9, "generated manifest must contain a gzip header");
  bytes[9] = bytes[9] === 3 ? 255 : 3;
  const changed = btoa(String.fromCharCode(...bytes));
  return source.replace(encoded, changed);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("generated artifact checks", () => {
  it("generates integration metadata before concurrent bundles", () => {
    for (const task of ["generate", "generate:force"]) {
      const generate = expandTask(task);
      const integration = generate.indexOf(
        "scripts/build/generate-integrations-module.ts",
      );
      const orchestrator = generate.indexOf("scripts/build/run-generate.ts");
      assert(integration >= 0 && orchestrator > integration, task);
    }
    assertStringIncludes(
      String(tasks["build:prepare"]),
      "deno task generate &&",
    );
    assertEquals(
      generators.has("scripts/build/generate-integrations-module.ts"),
      true,
    );
  });

  it("runs before source typechecking", () => {
    assertStringIncludes(
      String(tasks.typecheck),
      "deno task generate:manifests:check && deno check",
      "typecheck must fail on stale generated artifacts before source checking starts",
    );
  });

  it("runs at least one generator", () => {
    // Guards against a parsing change quietly emptying both sides and making
    // every assertion below vacuous.
    assertEquals(
      generators.size > 0,
      true,
      "no generators parsed out of `generate`",
    );
  });

  it("checks every generator that `generate` runs", () => {
    const unchecked = [...generators.keys()].filter((script) =>
      !checks.has(script)
    ).sort();

    assertEquals(
      unchecked,
      [],
      `these generators have no --check counterpart in generate:manifests:check, ` +
        `so their committed output can go stale without failing CI: ${
          unchecked.join(", ")
        }`,
    );
  });

  it("passes --check to every generator in the check task", () => {
    const missingFlag = [...checks.entries()]
      .filter(([, hasCheckFlag]) => !hasCheckFlag)
      .map(([script]) => script)
      .sort();

    assertEquals(
      missingFlag,
      [],
      `generate:manifests:check runs these without --check, so they would ` +
        `rewrite their output instead of verifying it: ${
          missingFlag.join(", ")
        }`,
    );
  });

  it("does not check a script that `generate` never runs", () => {
    const orphaned = [...checks.keys()].filter((script) =>
      !generators.has(script)
    ).sort();

    assertEquals(
      orphaned,
      [],
      `checked but never generated: ${orphaned.join(", ")}`,
    );
  });

  it("rejects unknown auth preset directories when generating the template manifest", async () => {
    const root = await createInvalidAuthManifestFixture(
      "templates/auth/custom-provider",
    );
    try {
      const result = await runTemplateManifestGenerator(root, []);
      const stderr = new TextDecoder().decode(result.stderr);

      assert(
        result.code !== 0,
        "unknown auth preset directories must fail manifest generation",
      );
      assertStringIncludes(stderr, "Unknown auth preset directory");
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("rejects provider auth files that override shared base files", async () => {
    const root = await createInvalidAuthManifestFixture("templates/auth/oidc");
    try {
      const result = await runTemplateManifestGenerator(root, []);
      const stderr = new TextDecoder().decode(result.stderr);

      assert(
        result.code !== 0,
        "auth provider overrides must fail manifest generation",
      );
      assertStringIncludes(stderr, "Auth provider file overrides base file");
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("layers auth base files before deterministic provider additions", async () => {
    const root = await createTemplateManifestFixture();
    try {
      const manifest: unknown = JSON.parse(
        await Deno.readTextFile(join(root, "templates/manifest.json")),
      );
      const templates = isRecord(manifest) && isRecord(manifest.templates)
        ? manifest.templates
        : undefined;
      const oidc = isRecord(templates?.["auth:oidc"])
        ? templates["auth:oidc"]
        : undefined;
      const files = isRecord(oidc?.files) ? oidc.files : undefined;

      assertEquals(files?.[".env.auth.example"], "BASE_ENV=<VALUE>\n");
      assertEquals(files?.["AUTH_SETUP.md"], "base setup\n");
      assertEquals(files?.["AUTH_PROVIDER_SETUP.md"], "provider setup\n");
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("keeps equivalent compressed manifest bytes when generating", async () => {
    const root = await createTemplateManifestFixture();
    const path = join(root, "templates/manifest.generated.ts");
    try {
      // Another Deno release encodes the same manifest with different gzip
      // bytes; regenerating must not turn that into a working-tree change.
      const equivalent = changeGzipOsByte(await Deno.readTextFile(path));
      await Deno.writeTextFile(path, equivalent);

      const result = await runTemplateManifestGenerator(root, []);
      assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
      assertEquals(await Deno.readTextFile(path), equivalent);

      await Deno.writeTextFile(
        path,
        `${equivalent}throw new Error("drift");\n`,
      );
      const wrapperDrift = await runTemplateManifestGenerator(root, []);
      assertEquals(
        wrapperDrift.code,
        0,
        new TextDecoder().decode(wrapperDrift.stderr),
      );
      assert(
        !(await Deno.readTextFile(path)).includes("drift"),
        "wrapper drift around an equivalent payload must be regenerated",
      );

      await Deno.writeTextFile(path, "export {};\n");
      const stale = await runTemplateManifestGenerator(root, []);
      assertEquals(stale.code, 0, new TextDecoder().decode(stale.stderr));
      assert(
        (await Deno.readTextFile(path)).includes(
          "COMPRESSED_TEMPLATE_MANIFEST_BASE64",
        ),
        "a stale manifest must be regenerated",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("checks compressed manifest content without rewriting its encoding", async () => {
    const root = await createTemplateManifestFixture();
    const path = join(root, "templates/manifest.generated.ts");
    try {
      const original = await Deno.readTextFile(path);
      const equivalent = changeGzipOsByte(original);
      await Deno.writeTextFile(path, equivalent);

      const equivalentResult = await runTemplateManifestGenerator(root, [
        "--check",
      ]);
      assertEquals(
        equivalentResult.code,
        0,
        new TextDecoder().decode(equivalentResult.stderr),
      );
      assertEquals(
        await Deno.readTextFile(path),
        equivalent,
        "the freshness check must not normalize equivalent gzip bytes",
      );

      const drifted = equivalent.replace(
        "COMPRESSED_TEMPLATE_MANIFEST_BASE64",
        "DRIFTED_TEMPLATE_MANIFEST_BASE64",
      );
      assert(
        drifted !== equivalent,
        "test fixture must invalidate the generated manifest",
      );
      await Deno.writeTextFile(path, drifted);

      const result = await runTemplateManifestGenerator(root, ["--check"]);

      assert(result.code !== 0, "manifest drift must fail the freshness check");
      const stderr = new TextDecoder().decode(result.stderr);
      assertStringIncludes(stderr, "templates/manifest.generated.ts is stale");
      assertEquals(
        await Deno.readTextFile(path),
        drifted,
        "the freshness check must not rewrite the committed manifest",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
});
