import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { BridgeError, errorMessage } from "./bridge-error.ts";
import type { BridgeTerminal } from "./bridge-terminal.ts";
import { readBody, sendError, sendJson } from "./http-messages.ts";
import { serveMcp } from "./mcp-endpoint.ts";
import type { Pairings } from "./pairings.ts";
import type { ServerProposals } from "./server-proposals.ts";
import type { ServerRegistry } from "./server-registry.ts";
import { BRIDGE_API_VERSION, BRIDGE_VERSION } from "./version.ts";
import { visibleText } from "./visible-text.ts";

/** Room for any real proposal, while one still fits a terminal's history. */
const MAX_BODY_BYTES = 64 * 1024;

const ERROR_STATUS: Readonly<Record<string, number>> = {
  body_too_large: 413,
  config_unreadable: 409,
  config_unwritable: 500,
  invalid_json: 400,
  invalid_proposal: 400,
  no_terminal: 409,
  pairing_code_inactive: 403,
  pairing_code_wrong: 403,
  pairings_unreadable: 500,
  proposal_unknown: 404,
  proposal_waiting: 409,
  server_skipped: 409,
  server_unknown: 404,
};

export interface BridgeParts {
  readonly pairings: Pairings;
  readonly registry: ServerRegistry;
  readonly proposals: ServerProposals;
  readonly terminal: BridgeTerminal;
}

/** The bridge's one listener: its own API under `/bridge`, and each server under its name. */
export function createBridgeServer(parts: BridgeParts): Server {
  const server = createServer((request, response) => {
    const { port } = server.address() as AddressInfo;
    serve(parts, request, response, `127.0.0.1:${port}`).catch((error: unknown) => {
      if (response.headersSent) response.destroy();
      else {
        const code = error instanceof BridgeError ? error.code : "bridge_failed";
        sendError(response, ERROR_STATUS[code] ?? 500, code, errorMessage(error));
      }
    });
  });
  return server;
}

async function serve(
  parts: BridgeParts,
  request: IncomingMessage,
  response: ServerResponse,
  host: string,
): Promise<void> {
  // A name that a site points at this computer arrives with the site's Host.
  if (request.headers.host !== host) {
    sendError(response, 403, "host_refused", `The bridge answers only to ${host}.`);
    return;
  }
  // Browser extensions have an Origin of their own scheme, and programs have none.
  const { origin } = request.headers;
  if (origin !== undefined && /^(?:null$|https?:)/iu.test(origin)) {
    sendError(response, 403, "origin_refused", "The bridge does not answer web pages.");
    return;
  }
  const [area, name, action, ...rest] = pathSegments(request.url ?? "");
  const route = `${request.method} ${[area, name].filter(Boolean).join("/")}`;
  if (route === "GET bridge") {
    const versions = { version: BRIDGE_VERSION, apiVersion: BRIDGE_API_VERSION };
    sendJson(response, 200, { name: "aper-mcp-bridge", ...versions });
    return;
  }
  if (route === "POST bridge/pair") {
    const body = (await readBody(request, MAX_BODY_BYTES)) as Record<string, unknown> | null;
    const text = (value: unknown): string => (typeof value === "string" ? value : "");
    const label = visibleText(text(body?.label).slice(0, 80)) || "a browser";
    const token = parts.pairings.pair(text(body?.code), label);
    parts.terminal.say(`Paired with ${label}.`);
    sendJson(response, 200, { token });
    return;
  }
  const token = /^Bearer (\S+)$/iu.exec(request.headers.authorization ?? "")?.[1];
  if (!token || !parts.pairings.accepts(token)) {
    sendError(response, 401, "not_paired", "This browser is not paired with the bridge.");
    return;
  }
  if (area === "servers" && name !== undefined && action === "mcp" && rest.length === 0) {
    await serveServer(parts.registry, name, request, response);
    return;
  }
  if (route === "DELETE bridge/pairing") {
    parts.pairings.forget(token);
    parts.terminal.say("A browser forgot its pairing.");
    sendJson(response, 200, {});
    return;
  }
  const body = area === "bridge" ? await callApi(parts, request, [name, action, ...rest]) : null;
  if (body === null) sendError(response, 404, "not_found", "The bridge has no such address.");
  else sendJson(response, 200, body);
}

/** The operations on servers and proposals; null for an address without one. */
async function callApi(
  { registry, proposals }: BridgeParts,
  request: IncomingMessage,
  [area, name, action, ...rest]: (string | undefined)[],
): Promise<object | null> {
  if (rest.length > 0) return null;
  const operation = `${request.method} ${area}${name === undefined ? "" : "/*"}${action ? `/${action}` : ""}`;
  switch (operation) {
    case "GET servers":
      return registry.list();
    case "POST start-all":
      registry.startAll();
      return registry.list();
    case "POST servers/*/start":
      registry.start(name!);
      return registry.list();
    case "POST servers/*/stop":
      await registry.stop(name!);
      return registry.list();
    case "DELETE servers/*":
      await registry.remove(name!);
      return registry.list();
    case "POST proposals": {
      const body = (await readBody(request, MAX_BODY_BYTES)) as { servers?: unknown } | null;
      const id = proposals.add(body?.servers);
      return { id, servers: proposals.outcome(id) };
    }
    case "GET proposals/*":
      return { id: name, servers: proposals.outcome(name!) };
    case "DELETE proposals/*":
      proposals.withdraw(name!);
      return { id: name, servers: proposals.outcome(name!) };
    default:
      return null;
  }
}

async function serveServer(
  registry: ServerRegistry,
  name: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const running = registry.running(name);
  if (running) {
    await serveMcp(running, request, response);
    return;
  }
  const state = registry.state(name);
  if (state)
    sendError(response, 503, "server_not_running", "This server is not running.", { ...state });
  else sendError(response, 404, "server_unknown", "mcp.json has no server with this name.");
}

function pathSegments(url: string): string[] {
  try {
    return url.split("?", 1)[0]!.split("/").slice(1).map(decodeURIComponent);
  } catch {
    return [];
  }
}
