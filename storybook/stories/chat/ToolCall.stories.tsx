import type { Meta, StoryObj } from "@storybook/react-vite";
import { type ChatDynamicToolPart, ChatContextProvider, ToolCall } from "veryfront/chat";
import {
  DocsCode,
  DocsComposition,
  DocsExampleAuto,
  DocsHero,
  DocsPage,
  DocsPropsTable,
  DocsSection,
} from "../../.storybook/docs";
import {
  completedToolPart,
  erroredToolPart,
  loadedSkillToolPart,
  loadingSkillToolPart,
  notConnectedToolPart,
  runningToolPart,
} from "../fixtures/chat";
import { StoryFrame } from "../support/StoryFrame";

const importCode = `import { ToolCall } from "veryfront/chat"`;

const compositionTree =
  `ToolCall  <- render it: <ToolCall tool={part} /> (compact row for skill tools)
ToolCall.Root  <- or compose it: context (tool, expanded state)
  +-- ToolCall.Trigger  <- tool icon + name + status badge + chevron
  +-- ToolCall.Body  <- collapsible region (renders when expanded)
        +-- ToolCall.Input   <- Parameters — highlighted JSON (or your children)
        +-- ToolCall.Output  <- Result — JSON / auto table (or your children)
        +-- ToolCall.Error   <- Alert with the failure text`;

function ToolCallDocsPage() {
  return (
    <DocsPage>
      <DocsHero
        title="ToolCall"
        lead="A single tool invocation, shown as one plain line read from the tool's name. In development the line opens to the parameters, result and error; on a deployed page it doesn't."
      />

      <DocsSection
        title="On a deployed page"
        description={'Each tool call is one line in plain words, read from the tool\'s name: it shimmers while running, then shows a check or a cross. On a deployed page that is all; in development a chevron opens the parameters, result and error. Pass `variant="card"` for the bordered card instead.'}
      >
        <DocsExampleAuto of={OnADeployedPage} />
      </DocsSection>

      <DocsSection
        title="Customer labels"
        description="Pass the tool definition's display metadata with the message part to use your own state labels. Missing states keep the readable fallback."
      >
        <DocsExampleAuto of={CustomerDisplay} />
      </DocsSection>

      <DocsSection
        title="Running"
        description={'With `variant="card"`, a running tool shows a \'Running\' status and its parameters.'}
      >
        <DocsExampleAuto of={Running} />
      </DocsSection>

      <DocsSection
        title="Completed"
        description="A finished tool call expands to show its parameters and result, with a 'Completed' status."
      >
        <DocsExampleAuto of={Completed} />
      </DocsSection>

      <DocsSection
        title="Error"
        description="When a tool fails, the card surfaces the failure text in an error Alert."
      >
        <DocsExampleAuto of={ErrorState} />
      </DocsSection>

      <DocsSection
        title="App not connected"
        description="When a tool stops because its app isn't connected, the card names the app, shows the command that connects it, and runs the turn again."
      >
        <DocsExampleAuto of={NotConnected} />
      </DocsSection>

      <DocsSection
        title="Compose"
        description="Drop to `ToolCall.Root` + parts to recompose the card — reorder the body, restyle a section with `className`, or replace the rendered value by passing children to `Input`/`Output`."
      >
        <DocsExampleAuto of={Composed} />
      </DocsSection>

      <DocsSection
        title="Skill (compact)"
        description={'Skill tools (`load_skill`) render as a compact single-line row instead of a card — a Sparkles icon while loading, a check once loaded. This is the `variant="compact"` presentation, applied automatically for skill parts.'}
      >
        <DocsExampleAuto of={SkillLoading} />
        <DocsExampleAuto of={SkillLoaded} />
      </DocsSection>

      <DocsSection title="Import">
        <DocsCode code={importCode} />
      </DocsSection>

      <DocsSection title="Composition">
        <DocsComposition>{compositionTree}</DocsComposition>
      </DocsSection>

      <DocsSection title="API Reference">
        <DocsPropsTable
          component="ToolCall"
          description="Expandable card for a single tool invocation"
          props={[
            {
              name: "tool",
              type: "ChatToolPart | ChatDynamicToolPart",
              description:
                "The tool part to render (name, state, input, output, errorText)",
            },
            {
              name: "variant",
              type: '"card" | "compact"',
              description:
                "Presentation only. Defaults to the plain line (the skill row for skill tools); `card` renders the bordered card.",
            },
          ]}
        />
      </DocsSection>
    </DocsPage>
  );
}

const meta = {
  title: "Chat/Components/ToolCall",
  component: ToolCall,
  tags: ["autodocs"],
  parameters: {
    layout: "fullscreen",
    docs: { page: ToolCallDocsPage },
  },
} satisfies Meta<typeof ToolCall>;

export default meta;
type Story = StoryObj<typeof meta>;

const searchKnowledgePart: ChatDynamicToolPart = {
  type: "dynamic-tool",
  toolCallId: "tool-search-knowledge-1",
  toolName: "veryfront__search_knowledge",
  state: "output-available",
  input: { query: "Bildad lay offer Ishmael" },
  output: { data: [{ path: "knowledge/source-c2b8937d.md" }], total_matches: 1 },
};

export const OnADeployedPage: Story = {
  tags: ["!dev"],
  parameters: {
    docs: {
      source: {
        code: `import { ToolCall } from "veryfront/chat";

// In production: one plain line per call, no JSON.
<ToolCall tool={part} />`,
      },
    },
  },
  render: () => (
    <StoryFrame maxWidth="720px">
      <div className="flex flex-col gap-3">
        <ToolCall tool={runningToolPart} />
        <ToolCall tool={{ ...searchKnowledgePart, display: { done: "Searched documents" } }} />
        <ToolCall tool={completedToolPart} />
        <ToolCall tool={erroredToolPart} />
      </div>
    </StoryFrame>
  ),
};

export const Running: Story = {
  tags: ["!dev"],
  parameters: {
    docs: {
      source: {
        code: `import { ToolCall } from "veryfront/chat";

<ToolCall
  variant="card"
  tool={{
    type: "tool-search_docs",
    toolCallId: "tool-search-docs-running",
    toolName: "search_docs",
    state: "input-available",
    input: { query: "agent run persistence" },
  }}
/>`,
      },
    },
  },
  render: () => (
    <StoryFrame maxWidth="720px">
      <ToolCall variant="card" tool={runningToolPart} />
    </StoryFrame>
  ),
};

export const Completed: Story = {
  tags: ["!dev"],
  parameters: {
    docs: {
      source: {
        code: `import { ToolCall } from "veryfront/chat";

// Tool cards collapse by default (the trigger row shows name + status).
// Pass \`defaultExpanded\` to open the params/result anatomy.
<ToolCall
  variant="card"
  defaultExpanded
  tool={{
    type: "tool-search_docs",
    toolCallId: "tool-search-docs-1",
    toolName: "search_docs",
    state: "output-available",
    input: { query: "agent run persistence" },
    output: [
      { title: "Runs", confidence: "high" },
      { title: "Agent guide", confidence: "medium" },
    ],
  }}
/>`,
      },
    },
  },
  render: () => (
    <StoryFrame maxWidth="720px">
      <ToolCall variant="card" tool={completedToolPart} defaultExpanded />
    </StoryFrame>
  ),
};

export const NotConnected: Story = {
  tags: ["!dev"],
  render: () => (
    <StoryFrame maxWidth="720px">
      <ChatContextProvider
        value={{
          messages: [],
          isLoading: false,
          error: null,
          input: "",
          setInput: () => {},
          onSubmit: () => {},
          onReload: () => {},
          models: [],
          attachments: [],
          isEmpty: false,
          isAtBottom: true,
          scrollToBottom: () => {},
          theme: {},
        }}
      >
        <ToolCall tool={notConnectedToolPart} />
      </ChatContextProvider>
    </StoryFrame>
  ),
};

export const Composed: Story = {
  tags: ["!dev", "acid-test"],
  parameters: {
    docs: {
      source: {
        code: `import { ToolCall } from "veryfront/chat";

// Recompose the card: Result first, a custom icon, and a restyled Output.
<ToolCall.Root tool={completedTool} defaultExpanded>
  <ToolCall.Trigger><span aria-hidden>🔧</span></ToolCall.Trigger>
  <ToolCall.Body>
    <ToolCall.Output className="ring-1 ring-[var(--edge)]" />
    <ToolCall.Input />
    <ToolCall.Error />
  </ToolCall.Body>
</ToolCall.Root>`,
      },
    },
  },
  render: () => (
    <StoryFrame maxWidth="720px">
      <ToolCall.Root tool={completedToolPart} defaultExpanded>
        <ToolCall.Trigger><span aria-hidden>🔧</span></ToolCall.Trigger>
        <ToolCall.Body>
          <ToolCall.Output className="ring-1 ring-[var(--edge)]" />
          <ToolCall.Input />
          <ToolCall.Error />
        </ToolCall.Body>
      </ToolCall.Root>
    </StoryFrame>
  ),
};

const ErrorState: Story = {
  name: "Error",
  tags: ["!dev"],
  parameters: {
    docs: {
      source: {
        code: `import { ToolCall } from "veryfront/chat";

<ToolCall
  variant="card"
  tool={{
    type: "tool-trigger_deploy",
    toolCallId: "tool-trigger-deploy-1",
    toolName: "trigger_deploy",
    state: "output-error",
    input: { project: "demo" },
    errorText: "Missing deploy token",
  }}
/>`,
      },
    },
  },
  render: () => (
    <StoryFrame maxWidth="720px">
      <ToolCall variant="card" tool={erroredToolPart} />
    </StoryFrame>
  ),
};

export const SkillLoading: Story = {
  tags: ["!dev"],
  parameters: {
    docs: {
      source: {
        code: `import { ToolCall } from "veryfront/chat";

<ToolCall
  variant="compact"
  tool={{
    type: "tool-load_skill",
    toolCallId: "tool-load-skill-loading",
    toolName: "load_skill",
    state: "input-available",
    input: { skillId: "support-escalation" },
  }}
/>`,
      },
    },
  },
  render: () => (
    <StoryFrame maxWidth="720px">
      <ToolCall variant="compact" tool={loadingSkillToolPart} />
    </StoryFrame>
  ),
};

export const SkillLoaded: Story = {
  tags: ["!dev"],
  parameters: {
    docs: {
      source: {
        code: `import { ToolCall } from "veryfront/chat";

<ToolCall
  variant="compact"
  tool={{
    type: "tool-load_skill",
    toolCallId: "tool-load-skill-1",
    toolName: "load_skill",
    state: "output-available",
    input: { skillId: "support-escalation" },
    output: { loaded: true },
  }}
/>`,
      },
    },
  },
  render: () => (
    <StoryFrame maxWidth="720px">
      <ToolCall variant="compact" tool={loadedSkillToolPart} />
    </StoryFrame>
  ),
};

// Exported as `Error` so the CSF story id stays `...--error`: the indexer derives
// the id from the export name, and `name:` only sets the displayed label. The local
// binding is `ErrorState` so it does not shadow the `Error` global (S2137).
export { ErrorState as Error };

/** Compare the existing inferred label with a builder's declared label. */
export const CustomerDisplay: Story = {
  tags: ["!dev"],
  render: () => (
    <StoryFrame maxWidth="720px">
      <div className="flex flex-col gap-3">
        <ToolCall tool={{ ...searchKnowledgePart, toolName: "search_book" }} />
        <ToolCall
          tool={{
            ...searchKnowledgePart,
            toolName: "search_book",
            display: {
              running: "Searching the book",
              done: "Searched the book",
              failed: "Could not search the book",
            },
          }}
        />
      </div>
    </StoryFrame>
  ),
};
