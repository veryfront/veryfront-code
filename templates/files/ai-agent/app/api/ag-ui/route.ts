import { createAgUiHandler } from "veryfront/agent";

// No agent id here: the handler runs the agent this project defines in
// `agents/`, so renaming that agent never breaks the chat. With several
// agents, the request names which one and the first in `agents/` order
// answers when it names none. An agent the app hides (`listed: false`) is
// refused.
export const POST = createAgUiHandler();

// To require credentials for programmatic callers, replace POST above with:
// import { getEnv } from "veryfront/platform/env";
// export const POST = createAgUiHandler({
//   authorize: (request) => {
//     const token = getEnv("AG_UI_TOKEN");
//     return Boolean(token) && request.headers.get("authorization") === `Bearer ${token}`;
//   },
// });
// Set AG_UI_TOKEN in your project's environment. For browser Chat, validate
// your application's session cookie instead; never send this secret to the browser.
