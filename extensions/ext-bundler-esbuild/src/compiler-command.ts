import process from "node:process";

/** Linux accounts writable anonymous mappings against RLIMIT_DATA. */
const SERVICE_DATA_KIB = 512 * 1024;
/** Admission allows at most four active and four slow checks. */
const CHECK_DATA_KIB = 128 * 1024;

/**
 * Bound compiler allocations before exec, without constraining its supervisor.
 * Go reserves a large, inaccessible address range, so RLIMIT_AS is unsuitable.
 * Keep stricter inherited limits and fail closed if the shell cannot set them.
 */
export function compilerCommand(
  command: readonly string[],
  mode: "service" | "check" = "service",
  platform = process.platform,
): string[] {
  if (platform !== "linux") return [...command];
  const limit = mode === "check" ? CHECK_DATA_KIB : SERVICE_DATA_KIB;
  // The Go heap target excludes runtime metadata and allocator reservations.
  // Leave headroom under the kernel boundary, especially for short-lived checks.
  const runtime = mode === "check"
    ? "export GOMEMLIMIT=16MiB GOGC=10 GOMAXPROCS=2"
    : "export GOMEMLIMIT=256MiB";
  return [
    "/bin/sh",
    "-c",
    `set -e
for kind in S H; do
  current=$(ulimit -$kind -d)
  if [ "$current" = unlimited ] || [ "$current" -gt ${limit} ]; then
    ulimit -$kind -d ${limit}
  fi
done
${runtime}
exec "$@"`,
    "veryfront-compiler",
    ...command,
  ];
}
