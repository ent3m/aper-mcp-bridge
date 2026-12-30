import { fork, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { createBridge, scriptedServer, until, type Protocol } from "./bridge-harness.ts";
import { testFolder } from "./test-folder.ts";

const CLI = fileURLToPath(new URL("cli-with-signals.ts", import.meta.url));
const windows = process.platform === "win32";

const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

const commands: ChildProcess[] = [];
afterAll(() => {
  for (const command of commands) command.kill("SIGKILL");
});

/** The real command, in a home folder of its own. */
async function runCommand(args: string[], mcpServers: Record<string, unknown> = {}) {
  const home = testFolder();
  mkdirSync(path.join(home, ".aper"));
  writeFileSync(path.join(home, ".aper", "mcp.json"), JSON.stringify({ mcpServers }));
  const command = fork(CLI, args, {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  commands.push(command);
  let output = "";
  command.stdout!.setEncoding("utf8").on("data", (text: string) => (output += text));
  command.stderr!.setEncoding("utf8").on("data", (text: string) => (output += text));
  // Not on "exit", when a busy test runner may not have read the last output yet.
  const exited = new Promise<number | null>((resolve) =>
    command.on("close", (code) => resolve(code)),
  );
  return { command, home, exited, output: () => output };
}

describe.concurrent("stopping leaves no process", () => {
  /** A server that ignores the end of its input, with a child of its own. */
  const stubborn = (protocol: Protocol) =>
    scriptedServer({ PROTOCOL: protocol, STAY_WITHOUT_INPUT: "1" });

  it("on Stop, and when the server is removed", async () => {
    const bridge = await createBridge({ a: stubborn("modern"), b: stubborn("legacy") });
    for (const name of ["a", "b"]) {
      await bridge.startServer(name);
      const { call, report } = await bridge.connect(name);
      const pids = [(await report()).pid as number, Number(await call("start_child"))];
      expect(pids.every(isAlive)).toBe(true);
      if (name === "a") await bridge.api("POST", "/bridge/servers/a/stop");
      else await bridge.api("DELETE", "/bridge/servers/b");
      await until(() => !pids.some(isAlive));
    }
  });

  it("on Stop while a server still starts", async () => {
    const bridge = await createBridge({ a: scriptedServer({ START_DELAY: "60000" }) });
    await bridge.api("POST", "/bridge/servers/a/start");
    await until(() => bridge.screen().includes("scripted server started"));
    await bridge.api("POST", "/bridge/servers/a/stop");
    expect((await bridge.state("a")).state).toBe("stopped");
    await bridge.api("POST", "/bridge/servers/a/start");
    expect((await bridge.state("a")).state).toBe("starting");
  });

  it.each<[string, NodeJS.Signals]>([
    ["Ctrl+C", "SIGINT"],
    ["a closed window", "SIGHUP"],
    ["a killed bridge", "SIGKILL"],
  ])("on %s", { timeout: 20_000 }, async (_, signal) => {
    const port = await freePort();
    const childFile = path.join(testFolder(), "pid");
    const env = { STAY_WITHOUT_INPUT: "1", PID_FILE: childFile };
    const { command, exited, output } = await runCommand(["--port", String(port), "--start-all"], {
      one: scriptedServer(env),
    });
    await until(() => output().includes('"one" is running.'));
    const pid = Number(readFileSync(childFile, "utf8"));
    expect(isAlive(pid)).toBe(true);
    if (signal === "SIGKILL" || !windows) command.kill(signal);
    else command.send(signal);
    const code = await exited;
    if (signal !== "SIGKILL") expect(code).toBe(0);
    await until(() => !isAlive(pid));
  });
});

describe.concurrent("the command", () => {
  it("explains a port already in use and exits with an error", async () => {
    const taken = createServer().listen(0, "127.0.0.1");
    await until(() => taken.listening);
    const { port } = taken.address() as AddressInfo;
    const { exited, output } = await runCommand(["--port", String(port), "--start-all"], {
      one: scriptedServer(),
    });
    expect(await exited).toBe(1);
    expect(output()).toContain(`Port ${port} is already in use.`);
    expect(output()).not.toContain("starting");
    taken.close();
  });

  it("keeps serving with an unreadable mcp.json, which it leaves alone", async () => {
    const port = await freePort();
    const { home, output } = await runCommand(["--port", String(port), "--start", "one"]);
    await until(() => output().includes("It has: none."));
    writeFileSync(path.join(home, ".aper", "mcp.json"), "{");
    expect((await fetch(`http://127.0.0.1:${port}/bridge`)).status).toBe(200);
  });

  it.each([["--port", "0"], ["--port", "x"], ["--nope"], ["--start"]])(
    "refuses %s %s",
    (...args) => {
      const command = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
      const { status, stderr } = spawnSync(process.execPath, [command, ...args], {
        encoding: "utf8",
      });
      expect(status).toBe(1);
      expect(stderr).not.toBe("");
    },
  );
});
