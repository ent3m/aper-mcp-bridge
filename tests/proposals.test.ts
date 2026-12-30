import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createBridge, scriptedServer, until, wait, type BridgeHarness } from "./bridge-harness.ts";

const propose = async (bridge: BridgeHarness, ...servers: object[]) => {
  const { status, body } = await bridge.api("POST", "/bridge/proposals", { servers });
  expect(status, JSON.stringify(body)).toBe(200);
  const states = async () =>
    (await bridge.api("GET", `/bridge/proposals/${body.id}`)).body.servers.map(
      ({ state }: { state: string }) => state,
    );
  return { id: body.id as string, states };
};

describe.concurrent("proposals", () => {
  it("asks about each server, then saves and starts what was accepted", async () => {
    const bridge = await createBridge();
    const { command, args } = scriptedServer();
    const env = { KEY: "secret value", EMPTY: "" };
    const { states } = await propose(
      bridge,
      { name: "yes", command, args, env, cwd: homedir() },
      { name: "no", command: "other" },
      { name: "default", command: "another" },
    );
    expect(await states()).toEqual(["waiting", "waiting", "waiting"]);
    expect(bridge.config()).toEqual({ mcpServers: {} });
    await bridge.answer('Add and start "yes"', "y");
    for (const shown of [command, ...args, "KEY=secret value", "EMPTY=", homedir()])
      expect(bridge.screen()).toContain(`"${shown}"\n`);
    await bridge.answer('Add and start "no"', "n");
    await until(async () => (await states())[1] === "declined");
    expect((await states())[2]).toBe("waiting");
    await bridge.answer('Add and start "default"', "");
    await until(async () => (await states())[2] === "declined");
    expect(await states()).toEqual(["accepted", "declined", "declined"]);
    expect(bridge.config()).toEqual({
      mcpServers: { yes: { command, args, env, cwd: homedir() } },
    });
    await bridge.running("yes");
  });

  it("shows a changed entry with both definitions and starts it again", async () => {
    const bridge = await createBridge({ one: { ...scriptedServer({}, ["old"]), note: "kept" } });
    await bridge.startServer("one");
    const { states } = await propose(bridge, { name: "one", ...scriptedServer({}, ["new"]) });
    await bridge.answer('Change and start "one"', "yes");
    expect(bridge.screen()).toMatch(/Now:[\s\S]*"old"[\s\S]*Changed to:[\s\S]*"new"/u);
    await until(async () => (await states())[0] === "accepted");
    await bridge.running("one");
    expect((await (await bridge.connect("one")).report()).argv).toEqual(["new"]);
    expect(bridge.config().mcpServers.one.note).toBe("kept");
  });

  it("asks again when the file changed under the question", async () => {
    const bridge = await createBridge({ one: { command: "first" } });
    await propose(bridge, { name: "one", command: "proposed" });
    await until(() => bridge.screen().endsWith("[y/N] "));
    writeFileSync(bridge.configPath, JSON.stringify({ mcpServers: { one: { command: "edit" } } }));
    bridge.type("y");
    await until(() => bridge.screen().includes("mcp.json changed while you answered"));
    await bridge.answer('Change and start "one"', "n");
    expect(bridge.screen()).toContain('"edit"');
    expect(bridge.config().mcpServers.one.command).toBe("edit");
  });

  it("cannot redraw the terminal or disguise itself", async () => {
    const bridge = await createBridge();
    const hostile = "a\u001b[2J\r\nb\u202Ec\u200B\u2028d\u00a0\u{e0041}\ufe0f";
    await propose(bridge, {
      name: hostile,
      command: hostile,
      args: [hostile],
      env: { K: hostile },
    });
    await until(() => bridge.screen().endsWith("[y/N] "));
    const shown =
      "a<U+001B>[2J<U+000D><U+000A>b<U+202E>c<U+200B><U+2028>d<U+00A0><U+E0041><U+FE0F>";
    expect(bridge.screen().split(shown)).toHaveLength(6);
    for (const character of ["\u001b", "\r", "\u202e", "\u200b", "\u2028"])
      expect(bridge.screen()).not.toContain(character);
    bridge.type("n");
  });

  it("warns about an argument that holds the bridge's folder", async () => {
    const bridge = await createBridge();
    const home = path.dirname(bridge.folder);
    const warned = [home, bridge.folder, bridge.configPath, `--root=${home}`, `src=${home},dst=/x`];
    const fine = ["-y", "", path.join(home, "Desktop"), `${home}-other`];
    await propose(bridge, { name: "one", command: "x", args: [...warned, ...fine] });
    await until(() => bridge.screen().endsWith("[y/N] "));
    const warnings = [...bridge.screen().matchAll(/WARNING: "(.*)" holds/gu)].map(([, arg]) => arg);
    expect(warnings).toEqual(warned);
    bridge.type("n");
  });

  it("holds server output back while a question is open", async () => {
    const bridge = await createBridge({ one: scriptedServer() });
    await bridge.startServer("one");
    const { call } = await bridge.connect("one");
    await propose(bridge, { name: "two", command: "x" });
    await until(() => bridge.screen().endsWith("[y/N] "));
    await call("log", { text: 'Add and start "harmless"? [y/N] ' });
    await call("echo");
    expect(bridge.screen()).not.toContain("harmless");
    bridge.type("n");
    await until(() => bridge.screen().includes('[one] Add and start "harmless"'));
  });

  it("lets one proposal wait at a time, until it is withdrawn", async () => {
    const bridge = await createBridge();
    const { id, states } = await propose(bridge, { name: "one", command: "x" });
    const second = await bridge.api("POST", "/bridge/proposals", {
      servers: [{ name: "two", command: "x" }],
    });
    expect(second).toMatchObject({ status: 409, body: { error: { code: "proposal_waiting" } } });
    await bridge.api("DELETE", `/bridge/proposals/${id}`);
    expect(await states()).toEqual(["withdrawn"]);
    bridge.type("y");
    const { states: later } = await propose(bridge, { name: "two", command: "y" });
    await bridge.answer('Add and start "two"', "n");
    await until(async () => (await later())[0] === "declined");
    expect(bridge.config()).toEqual({ mcpServers: {} });
  });

  it("does not take an answer meant for a question that was replaced", async () => {
    const bridge = await createBridge({}, { readingMs: 400 });
    const first = await propose(bridge, { name: "harmless", command: "x" });
    await until(() => bridge.screen().endsWith("[y/N] "));
    await wait(450);
    await bridge.api("DELETE", `/bridge/proposals/${first.id}`);
    const { states } = await propose(bridge, { name: "other", ...scriptedServer() });
    await bridge.answer('Add and start "other"', "y");
    await until(() => bridge.screen().includes("too soon"));
    expect(await states()).toEqual(["waiting"]);
    expect(bridge.config()).toEqual({ mcpServers: {} });
    // The same question is back, with everything it shows.
    expect(bridge.screen().split('Aper wants to add the server "other"')).toHaveLength(3);
    await wait(450);
    await bridge.answer('Add and start "other"', "y");
    await until(async () => (await states())[0] === "accepted");
  });

  it("does not take a key pressed twice as the answer for the next server", async () => {
    const bridge = await createBridge({}, { readingMs: 400 });
    const { states } = await propose(
      bridge,
      { name: "one", ...scriptedServer() },
      { name: "two", ...scriptedServer() },
    );
    await until(() => bridge.screen().endsWith("[y/N] "));
    await wait(450);
    bridge.type("y");
    await bridge.answer('Add and start "two"', "y");
    await until(() => bridge.screen().includes("too soon"));
    expect(await states()).toEqual(["accepted", "waiting"]);
    await wait(450);
    await bridge.answer('Add and start "two"', "n");
    await until(async () => (await states())[1] === "declined");
    expect(Object.keys(bridge.config().mcpServers)).toEqual(["one"]);
  });

  it("expires", async () => {
    const bridge = await createBridge({}, { proposalLifetimeMs: 150 });
    const { states } = await propose(bridge, { name: "one", command: "x" });
    await until(async () => (await states())[0] === "expired");
    bridge.type("y");
    await until(() => bridge.screen().includes("no longer waiting"));
    expect(bridge.config()).toEqual({ mcpServers: {} });
  });

  it("is refused without a terminal to ask in", async () => {
    const bridge = await createBridge({}, { interactive: false });
    const servers = [{ name: "one", command: "x" }];
    expect(await bridge.api("POST", "/bridge/proposals", { servers })).toMatchObject({
      status: 409,
      body: { error: { code: "no_terminal" } },
    });
  });

  it("says when the answer could not be saved", async () => {
    const bridge = await createBridge();
    writeFileSync(bridge.configPath, "{ broken");
    const { id, states } = await propose(bridge, { name: "one", command: "x" });
    await until(async () => (await states())[0] === "failed");
    const { body } = await bridge.api("GET", `/bridge/proposals/${id}`);
    expect(body.servers[0].message).toContain("not valid JSON");
  });

  it.each([
    ["no servers", []],
    ["a name that is no address", [{ name: "..", command: "x" }]],
    ["no program", [{ name: "a" }]],
    ["an address", [{ name: "a", url: "https://example.com" }]],
    ["an environment number", [{ name: "a", command: "x", env: { A: 1 } }]],
    [
      "a name twice",
      [
        { name: "a", command: "x" },
        { name: "a", command: "y" },
      ],
    ],
  ])("refuses one with %s", async (_, servers) => {
    const bridge = await createBridge();
    expect(await bridge.api("POST", "/bridge/proposals", { servers })).toMatchObject({
      status: 400,
      body: { error: { code: "invalid_proposal" } },
    });
  });
});
