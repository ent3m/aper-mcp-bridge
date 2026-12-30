import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BridgeError, errorMessage } from "./bridge-error.ts";
import type { BridgeTerminal } from "./bridge-terminal.ts";
import {
  readServerDefinition,
  serverFolder,
  serverNameProblem,
  type ServerDefinition,
} from "./server-config-file.ts";
import type { ServerRegistry } from "./server-registry.ts";
import { visibleText } from "./visible-text.ts";

const LIFETIME_MS = 10 * 60_000;
/** Outcomes kept for a tab that has not read them yet. */
const KEPT_OUTCOMES = 20;

type AnswerState = "waiting" | "accepted" | "declined" | "expired" | "withdrawn" | "failed";

interface ProposedServer {
  readonly name: string;
  readonly definition: ServerDefinition;
  state: AnswerState;
  message?: string;
}

interface Proposal {
  readonly id: string;
  readonly servers: readonly ProposedServer[];
  readonly ending: AbortController;
}

/**
 * Servers Aper asks to add. Accepting one means running a program, so only the person at the
 * terminal can, after seeing everything that would be saved.
 */
export class ServerProposals {
  readonly #registry: ServerRegistry;
  readonly #terminal: BridgeTerminal;
  readonly #lifetimeMs: number;
  readonly #proposals = new Map<string, Proposal>();
  #waiting: Proposal | null = null;

  constructor(registry: ServerRegistry, terminal: BridgeTerminal, lifetimeMs = LIFETIME_MS) {
    this.#registry = registry;
    this.#terminal = terminal;
    this.#lifetimeMs = lifetimeMs;
  }

  /** Puts a proposal before the user and returns its ID at once. */
  add(servers: unknown): string {
    if (!this.#terminal.interactive)
      throw new BridgeError(
        "no_terminal",
        "The bridge runs without a window to ask in, so it cannot add servers.",
      );
    if (this.#waiting)
      throw new BridgeError(
        "proposal_waiting",
        "Another proposal is waiting for an answer in the bridge's window.",
      );
    const proposal: Proposal = {
      id: randomUUID(),
      servers: readProposedServers(servers),
      ending: new AbortController(),
    };
    this.#proposals.set(proposal.id, proposal);
    const [oldest] = this.#proposals.keys();
    if (this.#proposals.size > KEPT_OUTCOMES) this.#proposals.delete(oldest!);
    this.#waiting = proposal;
    void this.#ask(proposal);
    return proposal.id;
  }

  outcome(id: string): { name: string; state: AnswerState; message?: string }[] {
    return this.#find(id).servers.map(({ name, state, message }) => ({
      name,
      state,
      ...(message === undefined ? {} : { message }),
    }));
  }

  withdraw(id: string): void {
    this.#end(this.#find(id), "withdrawn");
  }

  #find(id: string): Proposal {
    const proposal = this.#proposals.get(id);
    if (!proposal)
      throw new BridgeError("proposal_unknown", "The bridge does not know this proposal.");
    return proposal;
  }

  #end(proposal: Proposal, state: "expired" | "withdrawn"): void {
    for (const server of proposal.servers) if (server.state === "waiting") server.state = state;
    if (this.#waiting === proposal) this.#waiting = null;
    proposal.ending.abort();
  }

  async #ask(proposal: Proposal): Promise<void> {
    const timer = setTimeout(() => this.#end(proposal, "expired"), this.#lifetimeMs);
    for (const server of proposal.servers) {
      try {
        const accepted = await this.#confirm(server, proposal.ending.signal);
        if (proposal.ending.signal.aborted) break;
        if (accepted) {
          this.#registry.file.save(server.name, server.definition);
          await this.#registry.stop(server.name);
          this.#registry.start(server.name);
        }
        server.state = accepted ? "accepted" : "declined";
      } catch (error) {
        server.state = "failed";
        server.message = errorMessage(error);
        this.#terminal.say(`"${visibleText(server.name)}" was not added. ${server.message}`);
      }
    }
    clearTimeout(timer);
    if (this.#waiting === proposal) this.#waiting = null;
    else this.#terminal.say("The proposal is no longer waiting. Nothing more was added.");
  }

  async #confirm({ name, definition }: ProposedServer, signal: AbortSignal): Promise<boolean> {
    for (;;) {
      const { servers, skipped } = this.#registry.file.read();
      const previous = servers.get(name);
      const unusable = skipped.get(name);
      const isChange = previous !== undefined || unusable !== undefined;
      const shown = visibleText(name);
      const question = [
        "",
        isChange
          ? `Aper wants to change the server "${shown}".`
          : `Aper wants to add the server "${shown}".`,
        ...(isChange ? ["  Now:"] : []),
        ...(previous ? describe(previous) : []),
        ...(unusable ? [`    not usable: ${unusable}`] : []),
        ...(isChange ? ["  Changed to:"] : []),
        ...describe(definition),
        ...warnings(definition, path.dirname(this.#registry.file.path)),
        "This runs a program with your rights. Accept only what you sent from Aper yourself.",
        `${isChange ? "Change" : "Add"} and start "${shown}"?`,
      ].join("\n");
      const accepted = await this.#terminal.confirm(question, signal);
      // The answer counts for what was shown, and the file may have changed since.
      const current = this.#registry.file.read().servers.get(name);
      if (!accepted || isDeepStrictEqual(previous, current)) return accepted;
      this.#terminal.say(`mcp.json changed while you answered, so please look at it again.`);
    }
  }
}

function readProposedServers(servers: unknown): ProposedServer[] {
  const refuse = (message: string): never => {
    throw new BridgeError("invalid_proposal", message);
  };
  if (!Array.isArray(servers) || servers.length === 0) return refuse("No server was proposed.");
  const names = new Set<string>();
  return servers.map((entry: unknown) => {
    const name = (entry as { name?: unknown } | null)?.name;
    if (typeof name !== "string") return refuse("A server without a name was proposed.");
    const definition = readServerDefinition(entry);
    const problem = serverNameProblem(name) ?? (typeof definition === "string" ? definition : null);
    if (problem) return refuse(`"${visibleText(name)}" cannot be added: ${problem}.`);
    if (names.has(name)) return refuse(`"${visibleText(name)}" was proposed twice.`);
    names.add(name);
    return { name, definition: definition as ServerDefinition, state: "waiting" };
  });
}

/** Everything that would be saved, one value to a line. Quotes show where a value ends. */
function describe({ command, args, env, cwd }: ServerDefinition): string[] {
  const line = (label: string, value: string) => `    ${label.padEnd(14)}"${visibleText(value)}"`;
  return [
    line("program", command),
    ...args.map((argument, index) => line(`argument ${index + 1}`, argument)),
    ...Object.entries(env).map(([name, value]) => line("environment", `${name}=${value}`)),
    ...(cwd === undefined ? [] : [line("folder", cwd)]),
  ];
}

/** Warns when a server could write to the file that lists what may be started. */
function warnings(definition: ServerDefinition, ownFolder: string): string[] {
  const reaches = (value: string): boolean => {
    if (value === "") return false;
    const target = path.resolve(serverFolder(definition), value);
    const inside = (inner: string, outer: string): boolean => {
      const way = path.relative(outer, inner);
      return way === "" || (way.split(path.sep)[0] !== ".." && !path.isAbsolute(way));
    };
    return inside(ownFolder, target) || inside(target, ownFolder);
  };
  // `--root=/home/me` and `src=/home/me,dst=/data` name folders too.
  return definition.args
    .filter((argument) => [argument, ...argument.split(/[,=]/u)].some(reaches))
    .map(
      (argument) =>
        `  WARNING: "${visibleText(argument)}" holds the bridge's own folder. This server could add programs to mcp.json, which would run later.`,
    );
}
