import { homedir } from "node:os";
import path from "node:path";
import { BridgeError, errorMessage } from "./bridge-error.ts";
import { jsonErrorPosition } from "./json-error-position.ts";
import { readPrivateFile, writePrivateFile } from "./private-files.ts";

/** What is started, exactly as written: nothing in it is expanded. */
export interface ServerDefinition {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

/**
 * Where a server runs. Without a folder of its own that is the home folder, not the one the
 * terminal happens to be in, whose project settings would change what `npx` does.
 */
export const serverFolder = ({ cwd }: ServerDefinition): string =>
  path.resolve(homedir(), cwd ?? ".");

export interface ServerConfiguration {
  readonly servers: ReadonlyMap<string, ServerDefinition>;
  /** Entries the bridge cannot run, each with the reason. */
  readonly skipped: ReadonlyMap<string, string>;
}

type JsonObject = Record<string, unknown>;
/** Numbers stay the text they were written as, past what a double can hold. */
const rawNumbers = JSON as unknown as {
  rawJSON(text: string): unknown;
  isRawJSON(value: unknown): boolean;
};
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !rawNumbers.isRawJSON(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && !value.includes("\0");

/** Why a name cannot be served, or null. The name is one segment of the server's address. */
export function serverNameProblem(name: string): string | null {
  if (name === "") return "it has no name";
  if (name === "." || name === "..") return "its name cannot be part of an address";
  if (name.length > 200) return "its name is longer than 200 characters";
  return name.isWellFormed() ? null : "its name is not valid text";
}

/** Reads one entry. The problem never quotes a value, which could be a key. */
export function readServerDefinition(entry: unknown): ServerDefinition | string {
  if (!isObject(entry)) return "it is not an object";
  const { command, args = [], env = {}, cwd } = entry;
  if (command === undefined && (entry.url !== undefined || entry.serverUrl !== undefined))
    return "it has an address instead of a command; add it in Aper instead";
  if (!isText(command) || command === "") return '"command" must be the name of a program';
  if (!Array.isArray(args) || !args.every(isText)) return '"args" must be a list of texts';
  if (!isObject(env) || !Object.values(env).every(isText))
    return '"env" must give each name a text, so numbers need quotes';
  if (Object.keys(env).some((name) => !/^[^=\0]+$/u.test(name)))
    return '"env" has a name that is empty or holds "="';
  if (cwd !== undefined && (!isText(cwd) || cwd === "")) return '"cwd" must be a folder';
  return {
    command,
    args,
    env: env as Record<string, string>,
    ...(cwd === undefined ? {} : { cwd }),
  };
}

const define = (target: JsonObject, key: string, value: unknown): void => {
  // Assignment would treat the name `__proto__` as something else.
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
};

/** `~/.aper/mcp.json`, the only list of servers. The user may edit it at any time. */
export class ServerConfigFile {
  readonly path: string;
  constructor(file: string) {
    this.path = file;
  }

  /** Creates the file when there is none. Returns whether it did. */
  create(): boolean {
    if (readPrivateFile(this.path) !== null) return false;
    writePrivateFile(this.path, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`);
    return true;
  }

  read(): ServerConfiguration {
    const servers = new Map<string, ServerDefinition>();
    const skipped = new Map<string, string>();
    for (const [name, entry] of Object.entries(this.#entries(this.#root()))) {
      const definition = readServerDefinition(entry);
      const problem =
        serverNameProblem(name) ?? (typeof definition === "string" ? definition : null);
      if (problem !== null) skipped.set(name, problem);
      else servers.set(name, definition as ServerDefinition);
    }
    return { servers, skipped };
  }

  /** Adds or changes one server and leaves every other entry and unknown field alone. */
  save(name: string, definition: ServerDefinition): void {
    const root = this.#root();
    const entries = this.#entries(root);
    const previous = isObject(entries[name]) && Object.hasOwn(entries, name) ? entries[name] : {};
    const { command: _command, args: _args, env: _env, cwd: _cwd, ...unknown } = previous;
    define(entries, name, { ...definition, ...unknown });
    define(root, "mcpServers", entries);
    this.#write(root);
  }

  /** Returns false when the file has no such entry. */
  remove(name: string): boolean {
    const root = this.#root();
    const entries = this.#entries(root);
    if (!Object.hasOwn(entries, name)) return false;
    delete entries[name];
    this.#write(root);
    return true;
  }

  #root(): JsonObject {
    let text: string | null;
    try {
      text = readPrivateFile(this.path);
    } catch (error) {
      throw new BridgeError("config_unreadable", `Cannot read mcp.json: ${errorMessage(error)}`);
    }
    if (text === null) return {};
    let root: unknown;
    try {
      root = JSON.parse(text, keepNumberSource as Parameters<typeof JSON.parse>[1]);
    } catch {
      throw new BridgeError(
        "config_unreadable",
        `mcp.json is not valid JSON: the error is at ${jsonErrorPosition(text)}.`,
      );
    }
    if (!isObject(root) || (root.mcpServers !== undefined && !isObject(root.mcpServers)))
      throw new BridgeError(
        "config_unreadable",
        'mcp.json must hold an object with "mcpServers", an object with one entry for each server.',
      );
    return root;
  }

  #entries(root: JsonObject): JsonObject {
    return (root.mcpServers as JsonObject | undefined) ?? {};
  }

  #write(root: JsonObject): void {
    try {
      writePrivateFile(this.path, `${JSON.stringify(root, null, 2)}\n`);
    } catch (error) {
      throw new BridgeError("config_unwritable", `Cannot write mcp.json: ${errorMessage(error)}`);
    }
  }
}

function keepNumberSource(_key: string, value: unknown, context: { source: string }): unknown {
  return typeof value === "number" ? rawNumbers.rawJSON(context.source) : value;
}
