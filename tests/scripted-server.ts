/**
 * A small stdio MCP server that does what the tests need.
 *
 * PROTOCOL: `modern` (2026-07-28) or `legacy`. A legacy one refuses a second `initialize`.
 * BEFORE_INITIALIZE: what a legacy server does with any earlier request: `refuse`, `exit` or `ignore`.
 * START_DELAY: milliseconds before it reads anything.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { eachLine } from "../src/each-line.ts";
import type { RpcMessage } from "../src/message-relay.ts";

const { PROTOCOL = "modern", BEFORE_INITIALIZE = "refuse", START_DELAY = "0" } = process.env;
const modern = PROTOCOL === "modern";

const tools = ["echo", "count", "ask", "add_tool", "log", "quit", "report", "start_child"];
/** What the tests ask for afterwards. */
const report = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  pid: process.pid,
  secret: process.env.SECRET,
  initializeParams: [] as unknown[],
  methods: [] as string[],
  cancelled: [] as string[],
  answers: {} as Record<string, unknown>,
};
const running = new Map<unknown, { tag: string; timer: NodeJS.Timeout }>();
const questions = new Map<unknown, (answer: RpcMessage) => void>();
let lastQuestion = 0;

const send = (message: object): void => {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
};
const complete = modern ? { resultType: "complete" } : {};
const uncached = modern ? { ttlMs: 0, cacheScope: "private" } : {};
const capabilities = {
  tools: { listChanged: true },
  resources: { listChanged: true, subscribe: true },
  experimental: { "test.example/kept": { listChanged: "not a list" } },
};
const serverInfo = { name: "scripted", version: "1" };

function receive(message: RpcMessage): void {
  const { id, method, params } = message;
  if (method === undefined) {
    questions.get(id)?.(message);
    return;
  }
  report.methods.push(method);
  if (id === undefined) {
    const call = running.get(params?.requestId);
    if (method !== "notifications/cancelled" || !call) return;
    clearInterval(call.timer);
    running.delete(params?.requestId);
    report.cancelled.push(call.tag);
    return;
  }
  const refuse = (text: string): void => send({ id, error: { code: -32601, message: text } });
  if (!modern && method !== "initialize" && report.initializeParams.length === 0) {
    if (BEFORE_INITIALIZE === "exit") process.exit(1);
    if (BEFORE_INITIALIZE === "refuse") refuse("Not initialized");
    return;
  }
  if (method === "server/discover" && modern) {
    const discovered = { supportedVersions: ["2026-07-28"], serverInfo, capabilities };
    send({ id, result: { ...complete, ...uncached, ...discovered } });
  } else if (method === "initialize" && !modern) {
    report.initializeParams.push(params);
    if (report.initializeParams.length > 1) refuse("Already initialized");
    else send({ id, result: { protocolVersion: "2025-11-25", serverInfo, capabilities } });
  } else if (method === "tools/list") {
    const listed = tools.map((name) => ({ name, inputSchema: { type: "object" } }));
    send({ id, result: { ...complete, ...uncached, tools: listed } });
  } else if (method === "tools/call") call(id, params!);
  else refuse("Method not found");
}

function call(id: unknown, params: NonNullable<RpcMessage["params"]>): void {
  const args = (params.arguments ?? {}) as Record<string, never>;
  const tag = args.tag as string;
  const finish = (value: unknown): void => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    send({ id, result: { ...complete, content: [{ type: "text", text }] } });
  };
  switch (params.name) {
    case "echo":
      send({
        id,
        result: {
          ...complete,
          content: [{ type: "text", text: JSON.stringify(args) }],
          _meta: { "test.example/unknown": { kept: true } },
        },
      });
      return;
    case "report":
      finish(report);
      return;
    case "add_tool":
      tools.push(args.name);
      send({ method: "notifications/tools/list_changed" });
      finish("added");
      return;
    case "log":
      console.error(args.text);
      finish("logged");
      return;
    case "quit":
      process.exit(args.code);
      break;
    case "start_child": {
      // It ignores the end of its input, as a server's own background process would.
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      finish(String(child.pid));
      return;
    }
    case "count": {
      let progress = 0;
      const { steps, delay = 20 } = args as unknown as { steps: number; delay?: number };
      const progressToken = params._meta?.progressToken;
      const timer = setInterval(() => {
        progress++;
        if (progressToken !== undefined)
          send({
            method: "notifications/progress",
            params: { progressToken, progress, total: steps, message: tag },
          });
        if (progress < steps) return;
        clearInterval(timer);
        running.delete(id);
        finish(`counted ${tag}`);
      }, delay);
      running.set(id, { tag, timer });
      return;
    }
    case "ask": {
      const question = {
        mode: "form",
        message: `Question of ${tag}`,
        requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      };
      const { inputResponses } = params as { inputResponses?: { q: unknown } };
      if (inputResponses) finish(inputResponses.q);
      else if (modern) {
        const inputRequests = { q: { method: "elicitation/create", params: question } };
        const requestState = "st\u00e4te\u2028";
        send({ id, result: { resultType: "input_required", requestState, inputRequests } });
      } else {
        const ask = (): void => {
          const questionId = `question-${++lastQuestion}`;
          questions.set(questionId, ({ result }) => {
            report.answers[tag] = result;
            finish(result);
          });
          send({ id: questionId, method: "elicitation/create", params: question });
        };
        setTimeout(ask, args.delay ?? 0);
      }
    }
  }
}

if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));
console.error("scripted server started");
setTimeout(() => {
  eachLine(process.stdin, (line) => receive(JSON.parse(line) as RpcMessage));
  if (process.env.STAY_WITHOUT_INPUT) setInterval(() => {}, 1_000);
}, Number(START_DELAY));
