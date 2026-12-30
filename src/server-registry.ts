import { BridgeError, errorMessage } from "./bridge-error.ts";
import type { BridgeTerminal } from "./bridge-terminal.ts";
import type { ServerConfiguration, ServerConfigFile } from "./server-config-file.ts";
import {
  ServerProcess,
  type RunningServer,
  type ServerState,
  type ServerTiming,
} from "./server-process.ts";
import { visibleText } from "./visible-text.ts";

/** What Aper may know of a server. Arguments and environment values can hold keys. */
export type ServerListing = { readonly name: string; readonly program: string } & ServerState;

/** Told about every process, so it can end those a killed bridge leaves. */
export interface ProcessWatcher {
  started(pid: number): void;
  ended(pid: number): void;
}

/** The servers of `mcp.json`, each with its process. The file is read anew for every use. */
export class ServerRegistry {
  readonly file: ServerConfigFile;
  readonly #terminal: BridgeTerminal;
  readonly #watcher: ProcessWatcher;
  readonly #timing: ServerTiming | undefined;
  readonly #processes = new Map<string, ServerProcess>();
  #reportedProblems = "";

  constructor(
    file: ServerConfigFile,
    terminal: BridgeTerminal,
    watcher: ProcessWatcher,
    timing?: ServerTiming,
  ) {
    this.file = file;
    this.#terminal = terminal;
    this.#watcher = watcher;
    this.#timing = timing;
  }

  list(): { servers: ServerListing[]; skipped: { name: string; reason: string }[] } {
    const { servers, skipped } = this.#read();
    return {
      servers: [...servers].map(([name, { command }]) => ({
        name,
        program: command,
        ...(this.#processes.get(name)?.state ?? { state: "stopped" }),
      })),
      skipped: [...skipped].map(([name, reason]) => ({ name, reason })),
    };
  }

  running(name: string): RunningServer | null {
    return this.#processes.get(name)?.running ?? null;
  }

  /** The state of a server that is in the file or was started from it; null for any other. */
  state(name: string): ServerState | null {
    const known = this.#processes.get(name)?.state;
    return known ?? (this.#read().servers.has(name) ? { state: "stopped" } : null);
  }

  start(name: string): void {
    const { servers, skipped } = this.#read();
    const definition = servers.get(name);
    if (!definition) {
      const reason = skipped.get(name);
      const names = [...servers.keys()].map(visibleText).join(", ") || "none";
      throw new BridgeError(
        reason ? "server_skipped" : "server_unknown",
        reason
          ? `"${visibleText(name)}" in mcp.json cannot be started: ${reason}.`
          : `mcp.json has no server named "${visibleText(name)}". It has: ${names}.`,
      );
    }
    let server = this.#processes.get(name);
    if (!server) this.#processes.set(name, (server = this.#createProcess(name)));
    server.start(definition);
  }

  startAll(): void {
    for (const name of this.#read().servers.keys()) this.start(name);
  }

  async stop(name: string): Promise<void> {
    await this.#processes.get(name)?.stop();
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.#processes.values()].map((server) => server.stop()));
  }

  /** Stops the server and takes its entry out of the file. */
  async remove(name: string): Promise<void> {
    if (!this.file.remove(name))
      throw new BridgeError(
        "server_unknown",
        `mcp.json has no server named "${visibleText(name)}".`,
      );
    this.#terminal.say(`Aper removed "${visibleText(name)}" from mcp.json.`);
    await this.stop(name);
    this.#processes.delete(name);
  }

  /** Reads the file and tells the user what is wrong with it, once for each new problem. */
  #read(): ServerConfiguration {
    let problems = "";
    try {
      const configuration = this.file.read();
      problems = [...configuration.skipped]
        .map(([name, reason]) => `"${visibleText(name)}" in mcp.json is skipped: ${reason}.`)
        .join("\n");
      return configuration;
    } catch (error) {
      problems = errorMessage(error);
      throw error;
    } finally {
      if (problems !== "" && problems !== this.#reportedProblems) this.#terminal.say(problems);
      this.#reportedProblems = problems;
    }
  }

  #createProcess(name: string): ServerProcess {
    const shown = visibleText(name);
    return new ServerProcess(
      {
        output: (line) => this.#terminal.serverLine(name, line),
        changed: (state) => this.#terminal.say(`"${shown}" ${describe(state)}`),
        processStarted: (pid) => this.#watcher.started(pid),
        processEnded: (pid) => this.#watcher.ended(pid),
      },
      this.#timing,
    );
  }
}

function describe(state: ServerState): string {
  if (state.state !== "exited")
    return {
      starting: "is starting. A first start may take minutes.",
      running: "is running.",
      stopped: "was stopped.",
    }[state.state];
  if (state.problem) return `did not start. ${state.problem.message}`;
  return state.exitCode === null
    ? "stopped by itself."
    : `stopped by itself (exit code ${state.exitCode}).`;
}
