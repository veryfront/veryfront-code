import type { Meta, StoryObj } from "@storybook/react-vite";
import * as React from "react";
import { Chat, extractSourcesFromParts, InlineCitation, Message, Sources } from "veryfront/chat";
import type { ChatMessage, Source, UseChatResult } from "veryfront/chat";
import {
  DocsCode,
  DocsComposition,
  DocsExampleAuto,
  DocsHero,
  DocsPage,
  DocsPropsTable,
  DocsSection,
} from "../../.storybook/docs";
import { bookConversation, createChangeHandler, sourceList } from "../fixtures/chat";
import { ReviewSurface, StoryFrame } from "../support/StoryFrame";

const importCode = `import { InlineCitation, Sources } from "veryfront/chat"`;

const compositionTree =
  `Sources  <- render it: <Sources sources={…} /> (flex-wrap row of pills)
Sources.Root  <- or compose it: context (sources, onSourceClick)
  +-- Sources.List  <- the flex-wrap row (one Pill per source)
        +-- Sources.Pill  <- numbered chip with hover snippet preview
InlineCitation  <- superscript citation marker with hover card`;

function SourcesDocsPage() {
  return (
    <DocsPage>
      <DocsHero
        title="Sources"
        lead="Retrieval citations — `Sources` renders a row of numbered source pills, and `InlineCitation` drops a citation marker inline in prose."
      />

      <DocsSection
        title="List"
        description="`Sources` renders each source as a numbered pill with a relevance dot and a hover snippet preview."
      >
        <DocsExampleAuto of={List} />
      </DocsSection>

      <DocsSection
        title="Inline"
        description="`InlineCitation` places a superscript marker inside running text; hovering reveals the source title, URL, snippet, and relevance."
      >
        <DocsExampleAuto of={Inline} />
      </DocsSection>

      <DocsSection
        title="Book passage"
        description="A knowledge agent's answer. Each page chip opens a card on hover or tap with the book, the page and the cited passage, the quoted words highlighted. A chip over two passages pages through them; on a phone the card is a bottom sheet."
      >
        <DocsExampleAuto of={BookPassage} />
      </DocsSection>

      <DocsSection
        title="Empty"
        description="`Sources` renders nothing when the source list is empty."
      >
        <DocsExampleAuto of={Empty} />
      </DocsSection>

      <DocsSection
        title="Compose"
        description="Drop to `Sources.Root` + `Sources.List` + `Sources.Pill` to recompose the row — reorder pills, restyle the list with `className`, or render your own set of pills."
      >
        <DocsExampleAuto of={Composed} />
      </DocsSection>

      <DocsSection title="Import">
        <DocsCode code={importCode} />
      </DocsSection>

      <DocsSection title="Composition">
        <DocsComposition>{compositionTree}</DocsComposition>
      </DocsSection>

      <DocsSection title="API Reference">
        <DocsPropsTable
          component="Sources"
          description="A flex-wrap row of numbered source pills"
          props={[
            {
              name: "sources",
              type: "Source[]",
              description:
                "Sources to render. Each has title, optional url, score, snippet, and page for a document.",
            },
            {
              name: "onSourceClick",
              type: "(source: Source, index: number) => void",
              description: "Called when a pill is clicked",
            },
            {
              name: "className",
              type: "string",
              description: "Additional class names for the container",
            },
          ]}
        />
        <DocsPropsTable
          component="InlineCitation"
          description="Inline citation chip (the page, or the number) with a card on hover or tap"
          props={[
            {
              name: "index",
              type: "number",
              description: "Zero-based citation index (displayed as index + 1)",
            },
            {
              name: "source",
              type: "Source",
              description: "Source shown in the hover card",
            },
            {
              name: "sources",
              type: "Source[]",
              description:
                "Every passage the marker cites; the card pages through them. A document source labels the chip with its page.",
            },
            {
              name: "quotes",
              type: "string[]",
              description: "Words the answer quotes; each one found in a passage is highlighted",
            },
            {
              name: "onClick",
              type: "(index: number) => void",
              description: "Called when the marker is clicked",
            },
            {
              name: "className",
              type: "string",
              description: "Additional class names for the marker button",
            },
          ]}
        />
      </DocsSection>
    </DocsPage>
  );
}

const meta = {
  title: "Chat/Components/Sources",
  component: Sources,
  tags: ["autodocs"],
  parameters: {
    layout: "fullscreen",
    docs: { page: SourcesDocsPage },
  },
} satisfies Meta<typeof Sources>;

export default meta;
type Story = StoryObj<typeof meta>;

export const List: Story = {
  tags: ["!dev"],
  parameters: {
    docs: {
      source: {
        code: `import { Sources } from "veryfront/chat";

<Sources
  sources={[
    { title: "Agent guide", url: "/docs/guides/agents", score: 0.92, snippet: "Agents accept messages, tools, and context, then emit AG-UI events." },
    { title: "Workflow guide", url: "/docs/guides/workflows", score: 0.76, snippet: "Workflows model durable multi-step execution with explicit steps and runs." },
  ]}
  onSourceClick={(source, index) => open(source.url)}
/>`,
      },
    },
  },
  render: () => (
    <StoryFrame maxWidth="720px">
      <ReviewSurface label="Sources">
        <Sources sources={sourceList} onSourceClick={() => undefined} />
      </ReviewSurface>
    </StoryFrame>
  ),
};

export const Inline: Story = {
  tags: ["!dev"],
  parameters: {
    docs: {
      source: {
        code: `import { InlineCitation } from "veryfront/chat";

<p>
  Agent runs emit AG-UI events and persist state{" "}
  <InlineCitation index={0} source={sources[0]} />{" "}
  while workflows keep durable step history{" "}
  <InlineCitation index={1} source={sources[1]} />.
</p>`,
      },
    },
  },
  render: () => (
    <StoryFrame maxWidth="720px">
      <ReviewSurface label="InlineCitation">
        <p className="text-sm leading-6 text-[var(--foreground)]">
          Agent runs emit AG-UI events and persist state{" "}
          <InlineCitation index={0} source={sourceList[0]} />{" "}
          while workflows keep durable step history{" "}
          <InlineCitation index={1} source={sourceList[1]} />.
        </p>
      </ReviewSurface>
    </StoryFrame>
  ),
};

export const Empty: Story = {
  tags: ["!dev"],
  parameters: {
    docs: {
      source: {
        code: `import { Sources } from "veryfront/chat";

<Sources sources={[]} />`,
      },
    },
  },
  render: () => (
    <StoryFrame maxWidth="720px">
      <ReviewSurface label="Empty">
        <Sources sources={[]} />
      </ReviewSurface>
    </StoryFrame>
  ),
};

export const Composed: Story = {
  tags: ["!dev", "acid-test"],
  parameters: {
    docs: {
      source: {
        code: `import { Sources } from "veryfront/chat";

// Recompose the row: reorder the pills and restyle the list.
<Sources.Root sources={sources}>
  <Sources.List className="gap-3">
    <Sources.Pill source={sources[1]} index={1} />
    <Sources.Pill source={sources[0]} index={0} />
  </Sources.List>
</Sources.Root>`,
      },
    },
  },
  render: () => (
    <StoryFrame maxWidth="720px">
      <ReviewSurface label="Composed">
        <Sources.Root sources={sourceList}>
          <Sources.List className="gap-3">
            <Sources.Pill source={sourceList[1]} index={1} />
            <Sources.Pill source={sourceList[0]} index={0} />
          </Sources.List>
        </Sources.Root>
      </ReviewSurface>
    </StoryFrame>
  ),
};

// The runtime cites by passage number: `[1]`, or `[1, 2]` for one chip over
// two passages. The chip shows the page, never the number.
const CITATION_MARKER = /\[(\d+(?:\s*,\s*\d+)*)\]/g;
const QUOTED = /"([^"]+)"/g;

/**
 * Answer text with each marker rendered as the real `InlineCitation`. The
 * quotes in the sentences a marker closes are highlighted in its passages.
 */
function CitedText(
  { text, sources }: { text: string; sources: Source[] },
): React.ReactElement {
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(CITATION_MARKER)) {
    const ids = match[1].split(",").map((id) => Number(id.trim()) - 1);
    const cited = ids.map((id) => sources[id]).filter((source) => source !== undefined);
    if (cited.length === 0 || match.index === undefined) continue;
    const sentences = text.slice(cursor, match.index);
    const quotes = [...sentences.matchAll(QUOTED)].map((quote) => quote[1]);
    nodes.push(sentences);
    nodes.push(
      <InlineCitation key={match.index} index={ids[0]} sources={cited} quotes={quotes} />,
    );
    cursor = match.index + match[0].length;
  }
  nodes.push(text.slice(cursor));
  return <p className="my-2 text-[15px] leading-7 text-[var(--foreground)]">{nodes}</p>;
}

/** The default answer anatomy, with the markers in the text wired to the message's passages. */
function CitedAnswer({ message }: { message: ChatMessage }): React.ReactElement {
  const sources = extractSourcesFromParts(message.parts);
  return (
    <Message.Root message={message}>
      <Message.Header />
      <Message.Content>
        {(part) =>
          part.type === "text"
            ? <CitedText text={part.content} sources={sources} />
            : <Message.Part part={part} />}
      </Message.Content>
      <div className="mt-1 flex h-6 items-center gap-0.5">
        <Message.Actions />
      </div>
    </Message.Root>
  );
}

function BookChat(): React.ReactElement {
  const [messages, setMessages] = React.useState<ChatMessage[]>(bookConversation);
  const [input, setInput] = React.useState("");

  const appendMessage = React.useCallback((text: string) => {
    if (!text.trim()) return;
    setMessages((current) => [
      ...current,
      {
        id: `book-user-${current.length + 1}`,
        role: "user",
        createdAt: new Date().toISOString(),
        parts: [{ type: "text", text }],
      },
    ]);
  }, []);

  const chat = React.useMemo<UseChatResult>(() => ({
    messages,
    input,
    isLoading: false,
    error: null,
    inferenceMode: "cloud",
    setInput,
    setModel: () => {},
    sendMessage: async ({ text }) => {
      appendMessage(text);
      setInput("");
    },
    editMessage: () => Promise.resolve(),
    getBranches: () => ({ current: 1, total: 1 }),
    switchBranch: () => {},
    reload: async () => setMessages(bookConversation),
    stop: () => {},
    setMessages,
    addToolOutput: () => {},
    handleInputChange: createChangeHandler(setInput),
    handleSubmit: async (event?: React.FormEvent) => {
      event?.preventDefault();
      appendMessage(input);
      setInput("");
    },
  }), [appendMessage, input, messages]);

  return (
    <div className="vf-story-canvas">
      <div className="vf-chat-panel">
        <Chat
          chat={chat}
          placeholder="Ask about the book"
          renderMessage={(message) =>
            message.role === "assistant"
              ? <CitedAnswer message={message} />
              : <Message message={message} />}
        />
      </div>
    </div>
  );
}

export const BookPassage: Story = {
  name: "Book passage",
  parameters: {
    docs: {
      source: {
        code: `import { extractSourcesFromParts, InlineCitation } from "veryfront/chat";

// Each source-document part carries the book, the page and the passage.
const passages = extractSourcesFromParts(message.parts);
// passages[0] -> { title: "Moby-Dick", page: 52, snippet: "… a perpendicular side ladder …" }

<p>
  Father Mapple gets into the pulpit by climbing "a perpendicular side ladder," …
  as if going up to "the main-top of his vessel."{" "}
  <InlineCitation
    index={0}
    sources={[passages[0], passages[1]]}
    quotes={["a perpendicular side ladder,", "the main-top of his vessel."]}
  />
</p>`,
      },
    },
  },
  render: () => <BookChat />,
};
