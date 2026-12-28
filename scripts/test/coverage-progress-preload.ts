// Deno's parallel reporter can print results from a file before its worker
// finishes, or print nothing if the worker hangs during module evaluation.
// Record an unload marker per worker, outside coverage profiles and stdout.
const progressDir = Deno.env.get("VERYFRONT_COVERAGE_PROGRESS_DIR");
if (progressDir) {
  const testModule = Deno.mainModule;
  addEventListener("unload", () => {
    try {
      // Separate marker files avoid competing appends from parallel workers.
      const marker = Deno.makeTempFileSync({ dir: progressDir });
      Deno.writeTextFileSync(marker, testModule);
    } catch {
      console.warn("Coverage shard: unable to record worker unload.");
    }
  });
}
