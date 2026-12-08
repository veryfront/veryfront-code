/** Internal worker modules must enter DNT's graph without becoming public APIs. */
export const NPM_WORKER_ENTRYPOINTS = [
  {
    name: "./__build/declarative-worker",
    path: "./src/config/declarative-evaluator-worker-entry.ts",
  },
  {
    name: "./__build/source-analysis-worker",
    path: "./src/routing/api/module-loader/source-analysis-worker-entry.ts",
  },
];

export async function finalizeNpmWorkerEntrypoints(
  outputRoot: string,
  pkg: { exports?: Record<string, unknown>; dependencies?: Record<string, string> },
): Promise<void> {
  await Promise.all(NPM_WORKER_ENTRYPOINTS.map(async (entry) => {
    const compiled = entry.path.replace(/^\.\//, "").replace(/\.ts$/, ".js");
    const worker = await Deno.stat(`${outputRoot}/esm/${compiled}`);
    if (!worker.isFile) {
      throw new Error(`Compiled worker entry missing: ${compiled}`);
    }
  }));
  if (pkg.exports) {
    for (const entry of NPM_WORKER_ENTRYPOINTS) delete pkg.exports[entry.name];
  }
  // First-party dependencies are added after their local packages are built.
  // Installing an unpublished RC parser during DNT postBuild would fail.
  if (pkg.dependencies) delete pkg.dependencies["@veryfront/ext-parser-babel"];
}
