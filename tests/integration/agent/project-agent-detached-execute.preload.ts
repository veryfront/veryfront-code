import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";

// Approval reads capture fetch at module load. Route this test API to the same loopback
// server as the event writer, before the production handler imports the approval client.
const localFetch = fetch;
await withMockFetch((url, init) => {
  const target = new URL(url instanceof Request ? url.url : url);
  if (
    target.hostname !== "runtime-api.test" || !target.pathname.endsWith("/approval-requirements")
  ) {
    throw new Error("Unexpected approval request");
  }
  target.hostname = "127.0.0.1";
  target.protocol = "http:";
  return localFetch(target, init);
}, () => import("#veryfront/tool/approval-api.ts"));
