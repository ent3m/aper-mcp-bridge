import type { IncomingMessage, ServerResponse } from "node:http";
import { readBody, sendError, sendJson } from "./http-messages.ts";
import {
  METHOD_NOT_FOUND,
  rpcError,
  type MessageRelay,
  type RelaySession,
  type RpcParams,
  type RpcMessage,
} from "./message-relay.ts";
import type { RunningServer } from "./server-process.ts";

const HEARTBEAT_MS = 15_000;
/**
 * Requests refused as unknown: those that would change the one connection every client shares, and
 * the one that stays open. A browser allows six open requests to the bridge's address, for all
 * servers and tabs together, and the next one would hang.
 */
const REFUSED_REQUESTS = [
  "logging/setLevel",
  "resources/subscribe",
  "resources/unsubscribe",
  "subscriptions/listen",
];
/** Notifications about a connection that is the bridge's own, or about tokens it never gave out. */
const CONNECTION_NOTIFICATIONS = [
  "notifications/initialized",
  "notifications/roots/list_changed",
  "notifications/progress",
];

/** Serves one running server over Streamable HTTP. */
export async function serveMcp(
  { relay, initializeResult }: RunningServer,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method === "GET") {
    sendError(response, 405, "method_not_allowed", "The bridge has no stream of notifications.");
    return;
  }
  const sessionId = request.headers["mcp-session-id"];
  const session = typeof sessionId === "string" ? relay.session(sessionId) : null;
  if (sessionId !== undefined && !session) {
    sendError(response, 404, "session_not_found", "This session has ended. Connect again.");
    return;
  }
  if (session && request.method === "DELETE") {
    relay.endSession(session);
    response.writeHead(200).end();
    return;
  }
  if (request.method !== "POST") {
    sendError(response, 405, "method_not_allowed", "Only POST is served here.");
    return;
  }
  const message = (await readBody(request)) as RpcMessage | null;
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    sendError(response, 400, "invalid_message", "The body must hold one JSON-RPC message.");
    return;
  }
  if (message.method === undefined || message.id === undefined) {
    if (message.method === undefined) {
      if (session) relay.answer(session, message);
    } else if (message.method === "notifications/cancelled") {
      if (session) relay.cancel(session, message);
    } else if (!CONNECTION_NOTIFICATIONS.includes(message.method)) relay.notify(message);
    response.writeHead(202).end();
    return;
  }
  const legacy = initializeResult !== null;
  if (message.method === "initialize" && legacy) {
    const capabilities = message.params?.capabilities as
      | { elicitation?: RelaySession["elicitation"] }
      | undefined;
    const { id } = relay.openSession(capabilities?.elicitation);
    const answer = {
      jsonrpc: "2.0",
      id: message.id,
      result: withoutSubscriptions(initializeResult),
    };
    sendJson(response, 200, answer, { "Mcp-Session-Id": id });
    return;
  }
  // The newer protocol has no `initialize`, and the older no `server/discover`, which tells a
  // client which of the two it met.
  const foreign = legacy ? "server/discover" : "initialize";
  if (message.method === foreign || REFUSED_REQUESTS.includes(message.method)) {
    sendJson(response, 200, rpcError(message.id, METHOD_NOT_FOUND, "Method not found"));
    return;
  }
  if (legacy && !session) {
    sendError(response, 400, "session_required", "Send initialize first.");
    return;
  }
  forward(relay, message, session, response);
}

function forward(
  relay: MessageRelay,
  message: RpcMessage,
  session: RelaySession | null,
  response: ServerResponse,
): void {
  const notify = openEventStream(response);
  let finished = false;
  const finish = (last: RpcMessage | null): void => {
    finished = true;
    if (last?.result && message.method === "server/discover")
      notify({ ...last, result: withoutSubscriptions(last.result) });
    else if (last) notify(last);
    response.end();
  };
  const id = relay.request(message, { notify, finish }, session);
  response.on("close", () => {
    if (!finished) relay.clientLeft(id);
  });
}

/** The answer to `initialize` or `server/discover` without the offers to announce changes. */
function withoutSubscriptions(result: RpcParams): RpcParams {
  const capabilities = { ...(result.capabilities as Record<string, object> | undefined) };
  for (const name of ["tools", "prompts", "resources"])
    if (capabilities[name])
      capabilities[name] = { ...capabilities[name], listChanged: undefined, subscribe: undefined };
  return { ...result, capabilities };
}

function openEventStream(response: ServerResponse): (message: RpcMessage) => void {
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
  response.flushHeaders();
  const heartbeat = setInterval(() => response.write(":\n\n"), HEARTBEAT_MS);
  response.on("close", () => clearInterval(heartbeat));
  return (message) => {
    if (!response.writableEnded && !response.destroyed)
      response.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  };
}
