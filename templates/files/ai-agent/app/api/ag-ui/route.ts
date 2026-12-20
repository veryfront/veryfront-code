import { createAgUiHandler } from "veryfront/agent";

// No agent id here: the handler runs the agent this project defines in
// `agents/`, so renaming that agent never breaks the chat. With several
// agents, the request names which one, and the handler refuses any the app
// does not offer.
export const POST = createAgUiHandler();
