import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { describe, expect, it } from "vite-plus/test";
import { createBridge, scriptedServer, until } from "./bridge-harness.ts";

describe.concurrent("starting servers", () => {
  it.each([
    ["exits on an unknown first request", { PROTOCOL: "legacy", BEFORE_INITIALIZE: "exit" }],
    ["ignores an unknown first request", { PROTOCOL: "legacy", BEFORE_INITIALIZE: "ignore" }],
    ["takes long, in the older protocol", { PROTOCOL: "legacy", START_DELAY: "1200" }],
    ["takes long, in the newer protocol", { PROTOCOL: "modern", START_DELAY: "1200" }],
  ])("serves one that %s", async (_, env) => {
    const bridge = await createBridge({ one: scriptedServer(env) });
    await bridge.startServer("one");
    const { client, report } = await bridge.connect("one");
    expect(client.getProtocolEra()).toBe(env.PROTOCOL);
    // A modern server that had met `initialize` was started again.
    expect((await report()).methods).not.toContain(
      env.PROTOCOL === "modern" ? "initialize" : "subscriptions/listen",
    );
  });

  it("starts exactly what the entry says, in the home folder unless it names one", async () => {
    const values = { SECRET: "$HOME %PATH% ${env:X}" };
    const args = ["$HOME", "%PATH%", "~", ""];
    const bridge = await createBridge({
      one: scriptedServer(values, args),
      two: { ...scriptedServer(), cwd: import.meta.dirname },
    });
    await Promise.all([bridge.startServer("one"), bridge.startServer("two")]);
    const report = await (await bridge.connect("one")).report();
    expect(report).toMatchObject({ argv: args, secret: values.SECRET, cwd: homedir() });
    expect((await (await bridge.connect("two")).report()).cwd).toBe(import.meta.dirname);
  });

  it("starts one, several, all, or none from the command", async () => {
    const servers = { a: scriptedServer(), b: scriptedServer(), c: scriptedServer() };
    const started = async (start: "all" | string[]) => {
      const bridge = await createBridge(servers, { start });
      const { body } = await bridge.api("GET", "/bridge/servers");
      const names = body.servers
        .filter(({ state }: { state: string }) => state !== "stopped")
        .map(({ name }: { name: string }) => name);
      return { names, screen: bridge.screen() };
    };
    expect((await started([])).names).toEqual([]);
    expect((await started(["b"])).names).toEqual(["b"]);
    expect((await started("all")).names).toEqual(["a", "b", "c"]);
    const some = await started(["a", "nope", "c"]);
    expect(some.names).toEqual(["a", "c"]);
    expect(some.screen).toContain('mcp.json has no server named "nope". It has: a, b, c.');
  });

  it("starts all from Aper, and leaves a running one as it is", async () => {
    const bridge = await createBridge({ a: scriptedServer(), b: scriptedServer() });
    await bridge.startServer("a");
    const { pid } = await (await bridge.connect("a")).report();
    await bridge.api("POST", "/bridge/start-all");
    await bridge.running("b");
    expect((await (await bridge.connect("a")).report()).pid).toBe(pid);
  });

  it("reads the file again for each start, and a running server keeps its definition", async () => {
    const bridge = await createBridge({ a: scriptedServer({}, ["old"]) });
    await bridge.startServer("a");
    const edited = { mcpServers: { a: scriptedServer({}, ["new"]), "b c/ü": scriptedServer() } };
    writeFileSync(bridge.configPath, JSON.stringify(edited));
    await bridge.startServer("b c/ü");
    await bridge.connect("b c/ü");
    expect((await (await bridge.connect("a")).report()).argv).toEqual(["old"]);
    await bridge.api("POST", "/bridge/servers/a/stop");
    expect((await bridge.state("a")).state).toBe("stopped");
    await bridge.startServer("a");
    expect((await (await bridge.connect("a")).report()).argv).toEqual(["new"]);
  });

  it.each([
    ["a missing program", { command: "aper-no-such-program" }, "program_not_found"],
    ["a missing folder", { command: "node", cwd: "/aper/no/such" }, "folder_not_found"],
  ])("explains %s", async (_, entry, code) => {
    const bridge = await createBridge({ one: entry });
    await bridge.api("POST", "/bridge/servers/one/start");
    await until(async () => (await bridge.state("one")).state === "exited");
    expect(await bridge.state("one")).toMatchObject({ exitCode: null, problem: { code } });
    expect(bridge.screen()).toContain('"one" did not start. ');
  });

  it("lists names, programs and states, never values", async () => {
    const bridge = await createBridge({
      one: scriptedServer({ KEY: "secret-env" }, ["secret-arg"]),
      remote: { url: "https://example.com/mcp" },
      number: { command: "x", env: { KEY: 12345 } },
    });
    const { body } = await bridge.api("GET", "/bridge/servers");
    expect(body.servers).toEqual([{ name: "one", program: process.execPath, state: "stopped" }]);
    expect(body.skipped.map(({ name }: { name: string }) => name)).toEqual(["remote", "number"]);
    expect(JSON.stringify(body)).not.toMatch(/secret|12345/u);
    expect(bridge.screen()).toContain('"remote" in mcp.json is skipped: it has an address');
  });

  it("shows what a server writes to stderr without letting it control the terminal", async () => {
    const bridge = await createBridge({ one: scriptedServer() });
    await bridge.startServer("one");
    const { call } = await bridge.connect("one");
    await call("log", { text: "\u001b[31mred\u001b[0m \u001b[2Jcleared \u202Eback" });
    await until(() => bridge.screen().includes("cleared"));
    expect(bridge.screen()).toContain("[one] red <U+001B>[2Jcleared <U+202E>back\n");
  });

  it("removes a server from the file and stops it", async () => {
    const bridge = await createBridge({ a: scriptedServer(), b: scriptedServer() });
    await bridge.startServer("a");
    expect((await bridge.api("DELETE", "/bridge/servers/a")).status).toBe(200);
    expect(Object.keys(bridge.config().mcpServers)).toEqual(["b"]);
    expect((await bridge.api("POST", "/servers/a/mcp", {})).status).toBe(404);
    expect((await bridge.api("DELETE", "/bridge/servers/a")).body.error.code).toBe(
      "server_unknown",
    );
  });
});
