import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { errorMessage, BridgeError } from "./bridge-error.ts";
import { eachLine } from "./each-line.ts";
import { MessageRelay, type RpcMessage, type RpcParams } from "./message-relay.ts";
import { endProcessTree } from "./process-tree.ts";
import { programNotFound, resolveProgram, serverEnvironment } from "./program-resolution.ts";
import { serverFolder, type ServerDefinition } from "./server-config-file.ts";
import { visibleText } from "./visible-text.ts";
import { BRIDGE_VERSION } from "./version.ts";

const MODERN_PROTOCOL = "2026-07-28";
const LEGACY_PROTOCOL = "2025-11-25";
/** After this long without an answer, the server either starts slowly or ignored the request. */
const SILENCE_MS = 3_000;
const LAST_OUTPUT_MS = 500;
const CLIENT_INFO = { name: "aper-mcp-bridge", version: BRIDGE_VERSION };

export type ServerState =
  | { readonly state: "stopped" | "starting" | "running" }
  | {
      readonly state: "exited";
      /** Null when no process ran, or a signal ended it. */
      readonly exitCode: number | null;
      /** Why, when it is not that the server ended by itself. */
      readonly problem?: { readonly code: string; readonly message: string };
    };

/** A server that answers, and how its protocol is served. */
export interface RunningServer {
  readonly relay: MessageRelay;
  /** The server's answer to the bridge's `initialize`; null in the newer protocol, without one. */
  readonly initializeResult: RpcParams | null;
}

export interface ServerProcessEvents {
  /** One line the server wrote to stderr, or to stdout without it being a message. */
  output(line: string): void;
  changed(state: ServerState): void;
  processStarted(pid: number): void;
  processEnded(pid: number): void;
}

/** Overrides for tests. */
export interface ServerTiming {
  readonly silenceMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

/** One process of the server. Finding its protocol may take several. */
interface Attempt {
  readonly relay: MessageRelay;
  readonly child: ChildProcess;
  readonly exited: Promise<number | null>;
}

type Negotiation =
  | { readonly outcome: "modern"; readonly initializeSent: boolean }
  | { readonly outcome: "legacy"; readonly initializeResult: RpcParams }
  | { readonly outcome: "refused"; readonly message: string }
  | { readonly outcome: "exited" };

/** One server of `mcp.json`: its process, its protocol and its state. */
export class ServerProcess {
  readonly #events: ServerProcessEvents;
  readonly #timing: Required<ServerTiming>;
  #state: ServerState = { state: "stopped" };
  #running: RunningServer | null = null;
  #attempt: Attempt | null = null;
  /** Replaced by every start and stop, so what an earlier one still does changes nothing. */
  #run = {};
  #ending: Promise<unknown> = Promise.resolve();

  constructor(events: ServerProcessEvents, timing: ServerTiming = {}) {
    this.#events = events;
    this.#timing = { silenceMs: timing.silenceMs ?? SILENCE_MS, now: timing.now ?? Date.now };
  }

  get state(): ServerState {
    return this.#state;
  }

  get running(): RunningServer | null {
    return this.#running;
  }

  /** Starts it, unless it already starts or runs. The state tells how it went. */
  start(definition: ServerDefinition): void {
    if (this.#state.state === "starting" || this.#state.state === "running") return;
    const run = (this.#run = {});
    this.#change({ state: "starting" });
    void this.#start(definition, run).catch((error: unknown) => {
      if (this.#run !== run) return;
      const code = error instanceof BridgeError ? error.code : "start_failed";
      this.#exited(null, { code, message: errorMessage(error) });
    });
  }

  /** Ends the server and every process it started. */
  async stop(): Promise<void> {
    this.#run = {};
    const wasActive = this.#attempt !== null || this.#state.state === "starting";
    this.#endAttempt("The server was stopped.");
    if (this.#state.state !== "stopped" && wasActive) this.#change({ state: "stopped" });
    await this.#ending;
  }

  async #start(definition: ServerDefinition, run: object): Promise<void> {
    await this.#ending;
    if (this.#run !== run) return;
    let attempt = this.#launch(definition);
    let found = await negotiate(attempt, this.#timing.silenceMs);
    if (this.#run !== run) return;
    if (found.outcome === "exited") {
      // Some servers exit on anything before `initialize`. A second start tells them from a
      // broken one.
      attempt = this.#launch(definition);
      found = await negotiate(attempt, null);
    } else if (found.outcome === "modern" && found.initializeSent) {
      // `initialize` may have fixed the connection to the older protocol.
      this.#endAttempt("The server was started again.");
      await this.#ending;
      if (this.#run !== run) return;
      attempt = this.#launch(definition);
      found = await negotiate(attempt, Number.POSITIVE_INFINITY);
    }
    if (this.#run !== run) return;
    if (found.outcome === "exited") {
      this.#exited(await attempt.exited);
      return;
    }
    if (found.outcome === "refused") {
      this.#endAttempt("The server refused the connection.");
      throw new BridgeError(
        "initialize_refused",
        `The server refused to start: ${visibleText(found.message.slice(0, 500))}`,
      );
    }
    void attempt.exited.then((code) => {
      if (this.#run === run) this.#exited(code);
    });
    this.#running = {
      relay: attempt.relay,
      initializeResult: found.outcome === "legacy" ? found.initializeResult : null,
    };
    this.#change({ state: "running" });
  }

  #launch(definition: ServerDefinition): Attempt {
    const cwd = serverFolder(definition);
    if (!existsSync(cwd))
      throw new BridgeError("folder_not_found", `The folder "${visibleText(cwd)}" does not exist.`);
    const env = serverEnvironment(definition.env);
    const program = resolveProgram(definition, env);
    const child = spawn(program.file, program.args, {
      cwd,
      env,
      stdio: "pipe",
      // A console or a process group of its own: Ctrl+C reaches the bridge alone, which then ends
      // the whole tree, instead of the parents first.
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const relay = new MessageRelay((message) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }, this.#timing.now);
    child.stdin.on("error", () => {});
    eachLine(child.stdout, (line) => {
      const message = parseMessage(line);
      if (message) relay.receive(message);
      else if (line.trim() !== "") this.#events.output(line);
    });
    eachLine(child.stderr, (line) => this.#events.output(line));
    const exited = new Promise<number | null>((resolve, reject) => {
      child.on("exit", (code) => {
        if (child.pid !== undefined) this.#events.processEnded(child.pid);
        // Its last words may still be in the pipes, which a process it left behind can hold open.
        const timer = setTimeout(() => resolve(code), LAST_OUTPUT_MS);
        child.on("close", () => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        if (child.pid === undefined)
          reject(error.code === "ENOENT" ? programNotFound(definition.command) : error);
      });
    });
    exited.catch(() => {});
    if (child.pid !== undefined) this.#events.processStarted(child.pid);
    return (this.#attempt = { relay, child, exited });
  }

  #endAttempt(reason: string): void {
    const attempt = this.#attempt;
    this.#attempt = null;
    this.#running = null;
    if (!attempt) return;
    attempt.relay.close(reason);
    const { child, exited } = attempt;
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    this.#ending = endProcessTree(child.pid).then(() => exited);
  }

  #exited(exitCode: number | null, problem?: { code: string; message: string }): void {
    this.#attempt?.relay.close("The server stopped before it answered.");
    // Elsewhere than on Windows, what an ended server left behind is still in its group.
    const pid = this.#attempt?.child.pid;
    if (pid !== undefined && process.platform !== "win32") this.#ending = endProcessTree(pid);
    this.#attempt = null;
    this.#running = null;
    this.#change({ state: "exited", exitCode, ...(problem ? { problem } : {}) });
  }

  #change(state: ServerState): void {
    this.#state = state;
    this.#events.changed(state);
  }
}

function parseMessage(line: string): RpcMessage | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as RpcMessage)
      : null;
  } catch {
    return null;
  }
}

/**
 * Finds the server's protocol with `server/discover`. An older server refuses that, or ignores it;
 * so after `silenceMs` it gets `initialize` as well. With null, `initialize` is all it gets.
 */
function negotiate({ relay, exited }: Attempt, silenceMs: number | null): Promise<Negotiation> {
  return new Promise((resolve, reject) => {
    let silence: ReturnType<typeof setTimeout> | undefined;
    let discovering = silenceMs !== null;
    let initializeSent = false;
    let refusal: string | null = null;
    const ask = (method: string, params: object, finish: (answer: RpcMessage) => void): void => {
      relay.request(
        { jsonrpc: "2.0", id: 0, method, params: { ...params } },
        { notify: () => {}, finish: (answer) => answer && finish(answer) },
      );
    };
    const initialize = (): void => {
      if (initializeSent) return;
      initializeSent = true;
      const params = {
        protocolVersion: LEGACY_PROTOCOL,
        capabilities: { elicitation: { form: {}, url: {} } },
        clientInfo: CLIENT_INFO,
      };
      ask("initialize", params, ({ result, error }) => {
        if (result) {
          relay.notify({ jsonrpc: "2.0", method: "notifications/initialized" });
          resolve({ outcome: "legacy", initializeResult: result });
          return;
        }
        refusal = error?.message ?? "it gave no reason";
        if (!discovering) resolve({ outcome: "refused", message: refusal });
      });
    };
    exited.then(() => resolve({ outcome: "exited" }), reject).finally(() => clearTimeout(silence));
    if (silenceMs === null) {
      initialize();
      return;
    }
    const meta = {
      "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL,
      "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    ask("server/discover", { _meta: meta }, ({ result }) => {
      clearTimeout(silence);
      discovering = false;
      if (Array.isArray(result?.supportedVersions)) resolve({ outcome: "modern", initializeSent });
      else if (refusal !== null) resolve({ outcome: "refused", message: refusal });
      else initialize();
    });
    if (Number.isFinite(silenceMs)) silence = setTimeout(initialize, silenceMs);
  });
}
