import type { Meta, StoryObj } from "@storybook/react-vite";
import * as React from "react";
import { Chat, type ChatMessage, ChatMessageList } from "veryfront/chat";
import {
  DocsCode,
  DocsComposition,
  DocsHero,
  DocsPage,
  DocsPropsTable,
  DocsSection,
} from "../../.storybook/docs";

/*
 * Long-transcript performance harness for `ChatMessageList`.
 *
 * Renders a deterministic transcript of `messageCount` turns (user questions,
 * markdown answers with lists and fenced code, runs of 2-4 tool calls) and
 * exposes `window.__vfChatPerf` in the preview iframe:
 *
 *   __vfChatPerf.mount         { start, committed, painted } in ms since navigation
 *   __vfChatPerf.scroll(ms)    scroll the list bottom -> top over `ms` in rAF steps
 *   __vfChatPerf.stream(ms, i) append a token to the last answer every `i` ms
 *   __vfChatPerf.dom()         { nodes, heapMB }
 *
 * Args: `messageCount`, `contentVisibility` (CSS containment on each row) and
 * `inChat` (inside `Chat.Root`, whose context changes on every token, as in `<Chat>`). URL form:
 * iframe.html?id=chat-performance-long-transcript--long-transcript&args=messageCount:1000;contentVisibility:!true
 *
 * Storybook's highlight feature walks every DOM node on each mutation, which
 * swamps a 1000+ message transcript. Measure a static build with
 * `features: { highlight: false }` in `.storybook/main.ts` to see the chat alone.
 *
 * `scroll` and `stream` resolve to frame stats: frames, p95, max, over16, over33,
 * longTaskMs, and (stream) React commits with their mean actualDuration. The
 * commit fields are left out when React's Profiler records nothing, as in a
 * production build without the profiling renderer.
 */

const importCode = `import { ChatMessageList } from "veryfront/chat"`;

const compositionTree =
  `LongTranscript  <- story harness: deterministic transcript + window.__vfChatPerf
  +-- ChatMessageList  <- the transcript under test (scroll container)
  |     +-- ChatMessageList.Content  <- default loop, one Message per turn
  |           +-- Message.Root [data-message-item]  <- the row content-visibility targets
  +-- Chat.Root  <- inChat: the context a real <Chat> gives, new on every token
  +-- <style>  <- contentVisibility: content-visibility: auto on each row`;

function LongTranscriptDocsPage() {
  return (
    <DocsPage>
      <DocsHero
        title="Long transcript"
        lead="A deterministic transcript of hundreds of turns for measuring `ChatMessageList` render, scroll and streaming cost."
      />
      <DocsSection title="Import">
        <DocsCode code={importCode} />
      </DocsSection>
      <DocsSection title="Composition">
        <DocsComposition>{compositionTree}</DocsComposition>
      </DocsSection>
      <DocsSection title="Args">
        <DocsPropsTable
          component="LongTranscript"
          description="Performance harness args"
          props={[
            {
              name: "messageCount",
              type: "number",
              default: "500",
              description:
                "Messages in the transcript (user and assistant turns)",
            },
            {
              name: "contentVisibility",
              type: "boolean",
              default: "false",
              description:
                "Apply content-visibility: auto; contain-intrinsic-size: auto 200px to every message row",
            },
            {
              name: "inChat",
              type: "boolean",
              default: "true",
              description:
                "Render inside Chat.Root, whose context changes on every token, as the <Chat> preset does",
            },
          ]}
        />
      </DocsSection>
    </DocsPage>
  );
}

// ---------------------------------------------------------------------------
// Deterministic transcript
// ---------------------------------------------------------------------------

/** mulberry32: small seeded PRNG so every run renders the same transcript. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const topics = [
  "the refund policy for annual plans",
  "how the payments agent retries a failed transfer",
  "which environments have the new rate limits",
  "the onboarding checklist for a new developer",
  "why the nightly report skipped Tuesday",
  "the difference between Preview and Production deploys",
  "how approvals are routed for transfers over €10,000",
  "the knowledge sources the support agent reads",
];

const questions = [
  (t: string) => `Can you summarise ${t}?`,
  (t: string) => `What changed recently in ${t}?`,
  (t: string) => `Walk me through ${t}, step by step.`,
  (t: string) => `Is there anything risky about ${t}?`,
  (t: string) => `Show me the code that handles ${t}.`,
];

const paragraphs = [
  "The short answer is yes, but only once the change has been deployed to Production. Preview environments keep the previous behaviour so you can compare both side by side before switching traffic.",
  "I checked the three most recent runs and the knowledge base. The behaviour comes from the agent's tool configuration rather than the model, so changing the prompt alone will not fix it.",
  "Two documents disagree here: the policy page says **30 days**, while the support macro still says *14 days*. The policy page was updated last, so I treated it as the source of truth.",
  "Nothing in the logs points to an outage. The run was skipped because the schedule was paused during the maintenance window and nobody resumed it afterwards.",
  "Approvals go to the account's checkers first. If nobody approves within the time limit the request expires, and the agent tells the requester to ask again rather than retrying on its own.",
];

const lists = [
  "- Confirm the environment variables are set in Production\n- Run the eval suite against the latest release\n- Check the approval route for large transfers\n- Announce the change in the team channel",
  "1. Open the project and pick the **Production** environment\n2. Review the pending deployments\n3. Promote the release once the checks are green\n4. Watch the first ten runs in the log",
  "- `search_knowledge` found 4 matching passages\n- `get_file` read the policy page (pages 3-4)\n- The newest passage is from last week",
];

const codeBlocks = [
  "```ts\nexport async function retryTransfer(id: string, attempts = 3) {\n  for (let i = 0; i < attempts; i++) {\n    const result = await transfers.submit(id);\n    if (result.ok) return result;\n    await sleep(2 ** i * 500);\n  }\n  throw new TransferFailedError(id);\n}\n```",
  '```json\n{\n  "schedule": "0 2 * * *",\n  "paused": true,\n  "timezone": "Europe/Berlin",\n  "lastRun": "2026-12-09T02:00:00Z"\n}\n```',
  "```bash\nveryfront deploy --environment production\nveryfront logs --follow --agent payments-desk\n```",
];

const toolQueries = [
  "refund policy annual plan",
  "transfer retry backoff",
  "rate limit environments",
  "onboarding checklist developer",
  "nightly report schedule",
  "approval threshold transfers",
];

function toolRun(
  rand: () => number,
  turn: number,
): ChatMessage["parts"] {
  const count = 2 + Math.floor(rand() * 3); // 2-4 calls
  const parts: ChatMessage["parts"] = [];
  for (let i = 0; i < count; i++) {
    const path = `knowledge/source-${
      (turn * 7 + i).toString(16).padStart(6, "0")
    }.md`;
    parts.push(
      i % 2 === 0
        ? {
          type: "dynamic-tool",
          toolCallId: `tool-${turn}-${i}`,
          toolName: "veryfront__search_knowledge",
          state: "output-available",
          input: { query: toolQueries[(turn + i) % toolQueries.length] },
          output: { data: [{ path }], total_matches: 1 + (turn % 5) },
        }
        : {
          type: "dynamic-tool",
          toolCallId: `tool-${turn}-${i}`,
          toolName: "veryfront__get_file",
          state: "output-available",
          input: { path, page_from: 1 + (turn % 40), page_to: 2 + (turn % 40) },
          output: { content: paragraphs[(turn + i) % paragraphs.length] },
        },
    );
  }
  return parts;
}

function answerText(rand: () => number, turn: number): string {
  const blocks = [paragraphs[turn % paragraphs.length]];
  if (rand() < 0.6) blocks.push(lists[Math.floor(rand() * lists.length)]);
  if (rand() < 0.35) {
    blocks.push(codeBlocks[Math.floor(rand() * codeBlocks.length)]);
  }
  if (rand() < 0.5) blocks.push(paragraphs[(turn + 2) % paragraphs.length]);
  return blocks.join("\n\n");
}

/** Build `count` messages, alternating user and assistant, ending on an answer. */
function buildLongTranscript(count: number, seed = 42): ChatMessage[] {
  const rand = seeded(seed);
  const start = Date.UTC(2026, 11, 1, 9, 0, 0);
  const messages: ChatMessage[] = [];
  for (let i = 0; i < count; i++) {
    const turn = Math.floor(i / 2);
    const createdAt = new Date(start + i * 45_000).toISOString();
    // Keep the last message an assistant answer so streaming has a target.
    const isUser = (count - i) % 2 === 0;
    if (isUser) {
      const topic = topics[Math.floor(rand() * topics.length)];
      const question = questions[Math.floor(rand() * questions.length)](topic);
      messages.push({
        id: `perf-user-${i}`,
        role: "user",
        createdAt,
        parts: [{ type: "text", text: question }],
      } as ChatMessage);
    } else {
      const parts: ChatMessage["parts"] = rand() < 0.6
        ? toolRun(rand, turn)
        : [];
      parts.push({ type: "text", text: answerText(rand, turn) });
      messages.push({
        id: `perf-assistant-${i}`,
        role: "assistant",
        createdAt,
        metadata: {},
        parts,
      } as ChatMessage);
    }
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Measurement harness
// ---------------------------------------------------------------------------

type FrameStats = {
  frames: number;
  p95: number;
  max: number;
  over16: number;
  over33: number;
  longTaskMs: number;
  commits?: number;
  commitMeanMs?: number;
};

type ChatPerfApi = {
  mount: { start: number; committed?: number; painted?: number };
  scroll: (durationMs?: number) => Promise<FrameStats>;
  stream: (durationMs?: number, intervalMs?: number) => Promise<FrameStats>;
  dom: () => { nodes: number; heapMB?: number };
};

declare global {
  interface Window {
    __vfChatPerf?: ChatPerfApi;
  }
}

const round = (n: number) => Math.round(n * 10) / 10;

/** Record rAF frame times until `durationMs` passes, calling `onFrame` each frame. */
function recordFrames(
  durationMs: number,
  onFrame: (elapsed: number) => void,
): Promise<FrameStats> {
  return new Promise((resolve) => {
    let longTaskMs = 0;
    let observer: PerformanceObserver | undefined;
    try {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) longTaskMs += entry.duration;
      });
      observer.observe({ type: "longtask", buffered: false });
    } catch {
      observer = undefined;
    }
    const deltas: number[] = [];
    let start = -1;
    let last = -1;
    const tick = (now: number) => {
      if (start < 0) {
        start = now;
        last = now;
      } else {
        deltas.push(now - last);
        last = now;
      }
      const elapsed = now - start;
      onFrame(Math.min(elapsed / durationMs, 1));
      if (elapsed < durationMs) {
        requestAnimationFrame(tick);
        return;
      }
      observer?.disconnect();
      const sorted = [...deltas].sort((a, b) => a - b);
      resolve({
        frames: deltas.length,
        p95: round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
        max: round(sorted[sorted.length - 1] ?? 0),
        over16: deltas.filter((d) => d > 16.7).length,
        over33: deltas.filter((d) => d > 33.4).length,
        longTaskMs: Math.round(longTaskMs),
      });
    };
    requestAnimationFrame(tick);
  });
}

const contentVisibilityCss =
  "[data-message-item]{content-visibility:auto;contain-intrinsic-size:auto 200px}";

type LongTranscriptArgs = {
  messageCount: number;
  contentVisibility: boolean;
  inChat: boolean;
};

function LongTranscriptHarness(
  { messageCount, contentVisibility, inChat }: LongTranscriptArgs,
) {
  const count = Math.max(2, Number(messageCount) || 500);
  const mountRef = React.useRef<ChatPerfApi["mount"]>({
    start: performance.now(),
  });
  const [messages, setMessages] = React.useState(() =>
    buildLongTranscript(count)
  );
  const [isLoading, setIsLoading] = React.useState(false);
  const commitsRef = React.useRef<number[] | null>(null);

  const onRender = React.useCallback<React.ProfilerOnRenderCallback>(
    (_id, _phase, actualDuration) => {
      commitsRef.current?.push(actualDuration);
    },
    [],
  );

  React.useLayoutEffect(() => {
    const mount = mountRef.current;
    mount.committed = performance.now();
    requestAnimationFrame(() => {
      setTimeout(() => {
        mount.painted = performance.now();
      }, 0);
    });

    const scroller = () =>
      document.querySelector<HTMLElement>("[data-message-list]") ?? undefined;

    window.__vfChatPerf = {
      mount,
      scroll: (durationMs = 3000) => {
        const el = scroller();
        if (!el) return Promise.reject(new Error("No [data-message-list]"));
        el.scrollTop = el.scrollHeight;
        const from = el.scrollTop;
        return recordFrames(durationMs, (t) => {
          el.scrollTop = from * (1 - t);
        });
      },
      stream: (durationMs = 3000, intervalMs = 30) => {
        const el = scroller();
        if (el) el.scrollTop = el.scrollHeight;
        commitsRef.current = [];
        setIsLoading(true);
        let token = 0;
        const timer = setInterval(() => {
          token += 1;
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            const parts = [...last.parts];
            let textIndex = parts.length - 1;
            while (textIndex > 0 && parts[textIndex].type !== "text") {
              textIndex -= 1;
            }
            const text = parts[textIndex] as { type: "text"; text: string };
            parts[textIndex] = {
              ...text,
              text: `${text.text}${
                token % 12 === 0 ? "\n\n" : " "
              }token${token}`,
            };
            return [...prev.slice(0, -1), { ...last, parts } as ChatMessage];
          });
        }, intervalMs);
        return recordFrames(durationMs, () => {}).then((stats) => {
          clearInterval(timer);
          setIsLoading(false);
          const commits = commitsRef.current ?? [];
          commitsRef.current = null;
          // Streaming always commits, so no recorded commit means React's
          // Profiler is inactive (a production build without the profiling
          // renderer). Leave the commit fields out rather than report zero.
          if (commits.length === 0) return stats;
          return {
            ...stats,
            commits: commits.length,
            commitMeanMs: round(
              commits.reduce((a, b) => a + b, 0) / commits.length,
            ),
          };
        });
      },
      dom: () => {
        const memory = (performance as Performance & {
          memory?: { usedJSHeapSize: number };
        }).memory;
        return {
          nodes: document.querySelectorAll("*").length,
          heapMB: memory ? round(memory.usedJSHeapSize / 1048576) : undefined,
        };
      },
    };
    return () => {
      delete window.__vfChatPerf;
    };
  }, []);

  return (
    <div className="flex h-screen flex-col">
      {contentVisibility ? <style>{contentVisibilityCss}</style> : null}
      <React.Profiler id="long-transcript" onRender={onRender}>
        {inChat
          ? (
            <Chat.Root
              messages={messages}
              isLoading={isLoading}
              status={isLoading ? "streaming" : "ready"}
              streamingMessageId={isLoading
                ? messages[messages.length - 1]?.id
                : null}
            >
              <ChatMessageList messages={messages} isLoading={isLoading} />
            </Chat.Root>
          )
          : <ChatMessageList messages={messages} isLoading={isLoading} />}
      </React.Profiler>
    </div>
  );
}

const meta = {
  title: "Chat/Performance/Long transcript",
  tags: ["autodocs"],
  parameters: {
    layout: "fullscreen",
    docs: { page: LongTranscriptDocsPage },
  },
  args: { messageCount: 500, contentVisibility: false, inChat: true },
  argTypes: {
    messageCount: { control: { type: "number", min: 2, step: 100 } },
    contentVisibility: { control: "boolean" },
    inChat: { control: "boolean" },
  },
  render: (args) => (
    // Remount on count change so the mount timing restarts.
    <LongTranscriptHarness key={args.messageCount} {...args} />
  ),
} satisfies Meta<LongTranscriptArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const LongTranscript: Story = {
  name: "Long transcript",
};

/** One-leaf override: skip layout and paint for off-screen rows, nothing re-implemented. */
export const ContentVisibility: Story = {
  name: "Content visibility",
  tags: ["acid-test"],
  args: { contentVisibility: true },
};
