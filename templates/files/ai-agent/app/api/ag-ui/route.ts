import { createAgUiHandler } from "veryfront/agent";

// No agent id here: the handler runs the agent this project defines in
// `agents/`, so renaming that agent never breaks the chat. With several
// agents, the request names which one and the first in `agents/` order
// answers when it names none. An agent the app hides (`listed: false`) is
// refused.
export const POST = createAgUiHandler();
