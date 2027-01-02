import type { ChatMessageMetadata, ChatUiMessageChunk } from "#veryfront/chat/protocol.ts";
import type { ConversationRunChunkMirror } from "../conversation/run-chunk-mirror.ts";
import { agentLogger } from "#veryfront/utils";

const RECORDING_SETTLE_TIMEOUT_MS = 10_000;

/** Records a deployed page's chat stream on its run, as hosted chat records its runs. */
export interface AgUiRunEventRecording {
  /** Queues one chunk. Never blocks or fails the page's stream. */
  record(chunk: ChatUiMessageChunk<ChatMessageMetadata>): void;
  /**
   * Waits for every queued event to reach the run, once; later calls share the
   * first. A failure is logged, never thrown: the run still finishes, and its
   * log says its events are incomplete. Resolves with whether every event did.
   */
  settle(): Promise<boolean>;
}

function describe(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "unknown error";
  }
}

/** Create the recording for a run, or one that records nothing when the run has no mirror. */
export function createAgUiRunEventRecording(
  runId: string,
  createMirror: (() => ConversationRunChunkMirror) | undefined,
): AgUiRunEventRecording {
  let mirror: ConversationRunChunkMirror | undefined;
  let failed = false;
  const fail = (error: unknown) => {
    if (failed) return;
    failed = true;
    agentLogger.error("AG-UI run could not record its events; its event log is incomplete", {
      runId,
      error: describe(error),
    });
  };
  try {
    mirror = createMirror?.();
  } catch (error) {
    fail(error);
  }
  let tail: Promise<void> = Promise.resolve();
  let settled: Promise<boolean> | undefined;

  return {
    record(chunk) {
      if (!mirror || failed) return;
      const target = mirror;
      tail = tail.then(() => failed ? undefined : target.handleChunk(chunk)).catch(fail);
    },
    settle() {
      settled ??= (async () => {
        const target = mirror;
        if (!target) return !failed;
        mirror = undefined;
        try {
          await tail;
          if (failed) return false;
          const snapshot = await target.flush({
            abortSignal: AbortSignal.timeout(RECORDING_SETTLE_TIMEOUT_MS),
            throwOnTimeoutRetry: true,
          });
          if (snapshot.disabled || snapshot.pendingEventCount > 0) {
            fail(new Error(snapshot.disableReason ?? "events were still pending"));
          }
        } catch (error) {
          fail(error);
        } finally {
          target.dispose();
        }
        return !failed;
      })();
      return settled;
    },
  };
}
