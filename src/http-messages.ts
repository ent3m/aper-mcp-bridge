import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { BridgeError } from "./bridge-error.ts";

export function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: OutgoingHttpHeaders = {},
): void {
  response
    .writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...headers,
    })
    .end(JSON.stringify(body));
}

/** Every refusal outside JSON-RPC has this shape. */
export function sendError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
  details: object = {},
): void {
  sendJson(response, status, { error: { code, message, ...details } });
}

export async function readBody(request: IncomingMessage, maxBytes = Infinity): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    length += chunk.byteLength;
    if (length > maxBytes) throw new BridgeError("body_too_large", "The request is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BridgeError("invalid_json", "The body is not valid JSON.");
  }
}
