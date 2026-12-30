import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "./bridge-error.ts";
import { createBridgeServer } from "./bridge-server.ts";
import type { BridgeTerminal } from "./bridge-terminal.ts";
import { Pairings } from "./pairings.ts";
import { openPrivateFolder } from "./private-files.ts";
import { ServerConfigFile } from "./server-config-file.ts";
import { ServerProposals } from "./server-proposals.ts";
import { ServerRegistry, type ProcessWatcher } from "./server-registry.ts";
import type { ServerTiming } from "./server-process.ts";
import { BRIDGE_VERSION } from "./version.ts";
import { visibleText } from "./visible-text.ts";

export interface BridgeOptions extends ServerTiming {
  /** `~/.aper`. Nothing outside it is written. */
  readonly folder: string;
  readonly port: number;
  readonly terminal: BridgeTerminal;
  /** The servers to start with the bridge. */
  readonly start: "all" | readonly string[];
  /** Override for tests. */
  readonly proposalLifetimeMs?: number;
}

export interface Bridge {
  readonly port: number;
  close(): Promise<void>;
}

/** Listens, then starts the servers it was told to. Rejects when it cannot do its work at all. */
export async function startBridge(options: BridgeOptions): Promise<Bridge> {
  const { folder, terminal } = options;
  openPrivateFolder(folder);
  const file = new ServerConfigFile(path.join(folder, "mcp.json"));
  const isNew = file.create();
  const pairings = new Pairings(path.join(folder, "bridge.json"), options.now);
  const unpaired = pairings.isEmpty();
  const guard = startProcessGuard();
  const registry = new ServerRegistry(file, terminal, guard, options);
  const proposals = new ServerProposals(registry, terminal, options.proposalLifetimeMs);
  const server = createBridgeServer({ pairings, registry, proposals, terminal });
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      guard.close();
      reject(
        new Error(
          error.code === "EADDRINUSE"
            ? `Port ${options.port} is already in use. The bridge may already run in another window; close that one first, or choose another port with --port.`
            : `Cannot listen on port ${options.port}: ${error.message}`,
        ),
      );
    });
    server.listen(options.port, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;

  const attempt = (action: () => void): void => {
    try {
      action();
    } catch (error) {
      terminal.say(errorMessage(error));
    }
  };
  const showCode = (): void => {
    terminal.say(`Pairing code: ${pairings.createCode()}  (type it into Aper within 10 minutes)`);
  };
  terminal.say(`aper-mcp-bridge ${BRIDGE_VERSION} on port ${port}`);
  terminal.say(`${isNew ? "Created" : "Servers are listed in"} ${file.path}`);
  try {
    const names = registry.list().servers.map(({ name }) => visibleText(name));
    terminal.say(names.length > 0 ? `Servers: ${names.join(", ")}` : "No servers yet.");
  } catch {
    // The registry has told the user what is wrong with the file.
  }
  terminal.say("Aper can connect now. Keep this window open: closing it stops every server.");
  if (unpaired) showCode();
  else terminal.say('To pair another browser, type "pair" and press Enter.');
  terminal.onCommand = (command) => {
    if (command === "pair") showCode();
    else if (command !== "") terminal.say('The only command is "pair".');
  };
  if (options.start === "all") attempt(() => registry.startAll());
  else for (const name of new Set(options.start)) attempt(() => registry.start(name));

  return {
    port,
    close: async () => {
      server.close();
      await registry.stopAll();
      server.closeAllConnections();
      guard.close();
    },
  };
}

function startProcessGuard(): ProcessWatcher & { close(): void } {
  // The same module as source and as published code, which differ in the extension.
  const own = fileURLToPath(import.meta.url);
  const script = path.join(path.dirname(own), `process-guard${path.extname(own)}`);
  const guard = spawn(process.execPath, [script], {
    // Apart from the window, so closing that does not end it too.
    detached: true,
    windowsHide: true,
    cwd: path.dirname(process.execPath),
    stdio: ["pipe", "ignore", "ignore"],
  });
  guard.on("error", () => {});
  guard.stdin.on("error", () => {});
  guard.unref();
  return {
    started: (pid) => guard.stdin.write(`+${pid}\n`),
    ended: (pid) => guard.stdin.write(`-${pid}\n`),
    close: () => guard.stdin.end(),
  };
}
