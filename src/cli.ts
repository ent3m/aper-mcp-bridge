#!/usr/bin/env node
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { errorMessage } from "./bridge-error.ts";
import { BridgeTerminal } from "./bridge-terminal.ts";
import { startBridge } from "./bridge.ts";
import { BRIDGE_VERSION } from "./version.ts";

const DEFAULT_PORT = 43117;
const USAGE = `Serves the MCP servers in ~/.aper/mcp.json to Aper.

  --start <name>   Start this server too. Can be repeated.
  --start-all      Start every server in mcp.json.
  --port <number>  Listen on another port than ${DEFAULT_PORT}. Enter the same port in Aper.
  --version        Print the version.
  --help           Print this text.`;

function readOptions() {
  const { values } = parseArgs({
    options: {
      start: { type: "string", multiple: true, default: [] },
      "start-all": { type: "boolean", default: false },
      port: { type: "string", default: String(DEFAULT_PORT) },
      version: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  const port = Number(values.port);
  if (!/^\d+$/u.test(values.port) || port < 1 || port > 65_535)
    throw new Error("--port must be a number from 1 to 65535.");
  return { ...values, port };
}

async function run(): Promise<void> {
  const options = readOptions();
  if (options.help || options.version) {
    console.log(options.help ? USAGE : BRIDGE_VERSION);
    return;
  }
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  const bridge = await startBridge({
    folder: path.join(homedir(), ".aper"),
    port: options.port,
    terminal: new BridgeTerminal(process.stdin, process.stdout, interactive),
    start: options["start-all"] ? "all" : options.start,
  });
  let closing = false;
  // SIGHUP is a closed window, on Windows too, where the process then has a few seconds left.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const)
    process.on(signal, () => {
      if (closing) process.exit(1); // The process guard ends what is left.
      closing = true;
      console.log("Stopping every server.");
      void bridge.close().finally(() => process.exit());
    });
}

run().catch((error: unknown) => {
  console.error(errorMessage(error));
  process.exit(1);
});
