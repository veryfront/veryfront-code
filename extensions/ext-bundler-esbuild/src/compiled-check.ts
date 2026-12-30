import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A compiled application cannot run the JavaScript supervisor through its own entry point. */
export function compiledCheck(command: readonly string[], code: string): {
  command: string[];
  cleanup: () => void;
} {
  const directory = mkdtempSync(join(tmpdir(), "veryfront-check-"));
  const input = join(directory, "input");
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  try {
    writeFileSync(input, code, { mode: 0o600 });
  } catch (error) {
    cleanup();
    throw error;
  }
  return {
    cleanup,
    command: [
      "/bin/sh",
      "-c",
      `input=$1
shift
# Preserve stdin before POSIX shells redirect asynchronous commands to /dev/null.
exec 3<&0
/bin/sh -c 'printf "%s\\n" "$$"; exec "$@"' veryfront-check-command "$@" < "$input" 3<&- &
compiler=$!
# The caller may close its output pipes before wait reports a signal exit.
trap '' PIPE
# Read only the control pipe. Compiler input never blocks caller-exit detection.
(read -r ignored; kill -KILL "$compiler" 2>/dev/null) <&3 &
watcher=$!
wait "$compiler"
status=$?
kill -KILL "$watcher" 2>/dev/null
wait "$watcher" 2>/dev/null
rm -f "$input"
rmdir "$(dirname "$input")"
case "$status" in
  137) kill -KILL "$$" ;;
  143) kill -TERM "$$" ;;
esac
exit "$status"`,
      "veryfront-check",
      input,
      ...command,
    ],
  };
}
