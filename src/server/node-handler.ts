import { createNodeRequestListener } from "#veryfront/platform/adapters/runtime/node/http-server.ts";

type NodeRequest = import("node:http").IncomingMessage;
type NodeResponse = import("node:http").ServerResponse;

/** Convert a Web API request handler into a Node.js HTTP listener. */
export function toNodeHandler(
  handler: (req: Request) => Promise<Response> | Response,
): (req: NodeRequest, res: NodeResponse) => void {
  const listen = createNodeRequestListener(handler, "localhost", "public");
  return (req, res) => {
    void listen(req, res);
  };
}
