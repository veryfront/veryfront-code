// Deno SSR fetches React from esm.sh even in an npm project. Serve only the
// matching installed peers so the required page checks work during CDN outages.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const version = require("react/package.json").version;
const modules = new Map([
  [`/react@${version}`, "react"],
  [`/react@${version}/jsx-runtime`, "react/jsx-runtime"],
  [`/react-dom@${version}/server`, "react-dom/server"],
]);

const fetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://esm.sh") return fetch(input, init);

  const specifier = modules.get(url.pathname);
  if (!specifier) throw new Error(`Unexpected starter module: ${url.pathname}`);
  const peer = JSON.stringify(pathToFileURL(require.resolve(specifier)).href);
  return Promise.resolve(
    new Response(`export * from ${peer}; export { default } from ${peer};`, {
      headers: { "content-type": "application/javascript" },
    }),
  );
};

await import("./node_modules/veryfront/bin/veryfront.js");
