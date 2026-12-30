import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll } from "vite-plus/test";
import { BridgeTerminal } from "../src/bridge-terminal.ts";
import { startBridge, type Bridge, type BridgeOptions } from "../src/bridge.ts";
import { testFolder } from "./test-folder.ts";

// Tests run at the same time, so what they leave ends with their file.
const bridges: Bridge[] = [];
afterAll(() => Promise.all(bridges.map((bridge) => bridge.close())));

export type Protocol = "modern" | "legacy";
export const SCRIPTED_SERVER = fileURLToPath(new URL("scripted-server.ts", import.meta.url));

export const scriptedServer = (env: Record<string, string> = {}, args: string[] = []) => ({
  command: process.execPath,
  args: [SCRIPTED_SERVER, ...args],
  env,
});

export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until<T>(read: () => T | Promise<T>, timeoutMs = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`Never happened: ${read.toString()}`);
    await wait(15);
  }
}

export interface ApiAnswer {
  status: number;
  // The tests read many shapes.
  // oxlint-disable-next-line typescript/no-explicit-any
  body: any;
}

/** A bridge in a folder of its own, with a terminal the test reads and types in. */
export async function createBridge(
  mcpServers: Record<string, unknown> = {},
  options: Partial<BridgeOptions> & {
    interactive?: boolean;
    pair?: boolean;
    /** The tests answer at once, unless this is what they are about. */
    readingMs?: number;
  } = {},
) {
  const home = testFolder();
  const folder = path.join(home, ".aper");
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = "";
  output.setEncoding("utf8").on("data", (text: string) => (shown += text));
  const configPath = path.join(folder, "mcp.json");
  const { interactive = true, pair = true, readingMs = 0, start = [], ...rest } = options;
  const open = async (startServers: BridgeOptions["start"]) =>
    startBridge({
      folder,
      port: 0,
      terminal: new BridgeTerminal(input, output, interactive, readingMs),
      start: startServers,
      silenceMs: 400,
      ...rest,
    });
  if (Object.keys(mcpServers).length > 0) {
    mkdirSync(folder);
    writeFileSync(configPath, JSON.stringify({ mcpServers }));
  }
  const bridge = await open(start);
  bridges.push(bridge);
  const address = `http://127.0.0.1:${bridge.port}`;
  let token = "";

  const api = async (
    method: string,
    route: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<ApiAnswer> => {
    const response = await fetch(address + route, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? null : JSON.parse(text) };
  };
  const code = () => /[\s\S]*Pairing code: (\S+)/u.exec(shown)![1]!;
  const harness = {
    address,
    folder,
    configPath,
    api,
    code,
    screen: () => shown,
    type: (line: string) => input.write(`${line}\n`),
    setToken: (value: string) => (token = value),
    token: () => token,
    config: () => JSON.parse(readFileSync(configPath, "utf8")),
    state: async (name: string) =>
      (await api("GET", "/bridge/servers")).body.servers.find(
        (server: { name: string }) => server.name === name,
      ),
    running: (name: string) => until(async () => (await harness.state(name))?.state === "running"),
    startServer: async (name: string) => {
      await api("POST", `/bridge/servers/${encodeURIComponent(name)}/start`);
      await harness.running(name);
    },
    /** Answers the question on screen once it is there. */
    answer: async (question: string, reply: string) => {
      await until(() => shown.endsWith(`${question}? [y/N] `));
      input.write(`${reply}\n`);
    },
    connect: (name: string, setup: ClientSetup = {}) => connect(address, () => token, name, setup),
  };
  if (pair) token = (await api("POST", "/bridge/pair", { code: code(), label: "Test" })).body.token;
  return harness;
}

export type BridgeHarness = Awaited<ReturnType<typeof createBridge>>;

interface ClientSetup {
  /** Answers questions; without it the client offers no elicitation. */
  onQuestion?: (message: string) => Promise<object> | object;
}

/** Aper's SDK client with Aper's options, and a count of the requests it holds open. */
async function connect(address: string, token: () => string, name: string, setup: ClientSetup) {
  const errors: string[] = [];
  let open = 0;
  const { onQuestion } = setup;
  const client = new Client(
    { name: "test", version: "1" },
    {
      versionNegotiation: { mode: "auto" },
      capabilities: onQuestion ? { elicitation: { form: {}, url: {} } } : {},
      listChanged: { tools: { autoRefresh: false, onChanged: () => {} } },
    },
  );
  if (onQuestion)
    client.setRequestHandler(
      "elicitation/create",
      async ({ params }) => (await onQuestion(params.message)) as { action: "accept" },
    );
  client.onerror = (error) => errors.push(error.message);
  const url = new URL(`${address}/servers/${encodeURIComponent(name)}/mcp`);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token()}` } },
    fetch: async (input, init) => {
      open++;
      const response = await fetch(input, init).catch((error: unknown) => {
        open--;
        throw error;
      });
      if (!response.body) open--;
      const body = response.body?.pipeThrough(
        new TransformStream({
          flush: () => {
            open--;
          },
        }),
      );
      const { status, headers } = response;
      return new Response(body, { status, headers });
    },
  });
  await client.connect(transport);
  const call = async (tool: string, args: object = {}, options: object = {}) => {
    const result = await client.callTool({ name: tool, arguments: { ...args } }, options);
    return (result.content as { text: string }[])[0]!.text;
  };
  return {
    client,
    errors,
    openRequests: () => open,
    call,
    report: async () => JSON.parse(await call("report")),
  };
}

/** Posts one message by hand, for what the SDK's client would never send. */
export async function post(
  harness: BridgeHarness,
  name: string,
  message: object,
  { session, signal }: { session?: string; signal?: AbortSignal } = {},
) {
  const response = await fetch(`${harness.address}/servers/${name}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${harness.token()}`,
      ...(session ? { "Mcp-Session-Id": session } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    signal,
  });
  return {
    status: response.status,
    session: response.headers.get("mcp-session-id"),
    /** Every message of the response, once it ends. */
    messages: async () => {
      const text = await response.text();
      return text.startsWith("{")
        ? [JSON.parse(text)]
        : [...text.matchAll(/^data: (.*)$/gmu)].map(([, data]) => JSON.parse(data!));
    },
  };
}

export async function openSession(harness: BridgeHarness, name: string, elicitation?: object) {
  const params = { protocolVersion: "2025-11-25", capabilities: { elicitation } };
  const { session } = await post(harness, name, { id: 1, method: "initialize", params });
  return session!;
}
