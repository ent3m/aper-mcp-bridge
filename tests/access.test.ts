import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { BRIDGE_API_VERSION, BRIDGE_VERSION } from "../src/version.ts";
import { createBridge, scriptedServer, type BridgeHarness } from "./bridge-harness.ts";

const pair = (bridge: BridgeHarness, code: string) =>
  bridge.api("POST", "/bridge/pair", { code, label: "Chrome" });
const listStatus = async (bridge: BridgeHarness, headers: Record<string, string> = {}) =>
  (await bridge.api("GET", "/bridge/servers", undefined, headers)).status;

/** `fetch` cannot set the Host header. */
const statusFor = (bridge: BridgeHarness, headers: Record<string, string>) =>
  new Promise<number>((resolve, reject) => {
    request(`${bridge.address}/bridge`, { headers }, (response) => {
      response.resume();
      resolve(response.statusCode!);
    })
      .on("error", reject)
      .end();
  });

describe.concurrent("access", () => {
  it("names itself to anyone, and nothing more without a token", async () => {
    const bridge = await createBridge({ one: scriptedServer() }, { pair: false });
    expect((await bridge.api("GET", "/bridge")).body).toEqual({
      name: "aper-mcp-bridge",
      version: BRIDGE_VERSION,
      apiVersion: BRIDGE_API_VERSION,
    });
    for (const [method, route] of [
      ["GET", "/bridge/servers"],
      ["POST", "/bridge/start-all"],
      ["POST", "/bridge/servers/one/start"],
      ["DELETE", "/bridge/servers/one"],
      ["POST", "/bridge/proposals"],
      ["DELETE", "/bridge/pairing"],
      ["POST", "/servers/one/mcp"],
      ["GET", "/other"],
    ] as const)
      expect(await bridge.api(method, route), route).toMatchObject({
        status: 401,
        body: { error: { code: "not_paired" } },
      });
    expect(await listStatus(bridge, { Authorization: "Bearer wrong" })).toBe(401);
  });

  it("pairs with the right code once, and stores only the token's hash", async () => {
    const bridge = await createBridge({}, { pair: false });
    const code = bridge.code();
    expect((await pair(bridge, "x")).body.error.code).toBe("pairing_code_wrong");
    const { token } = (await pair(bridge, code.replace("-", " "))).body;
    expect((await pair(bridge, code)).body.error.code).toBe("pairing_code_inactive");
    bridge.setToken(token);
    expect(await listStatus(bridge)).toBe(200);
    const stored = readFileSync(path.join(bridge.folder, "bridge.json"), "utf8");
    expect(stored).not.toContain(token);
    expect(JSON.parse(stored).pairings).toMatchObject([{ label: "Chrome" }]);
    expect(bridge.screen()).not.toContain(token);
  });

  it("ends a code after ten minutes, and `pair` shows a new one", async () => {
    let now = Date.now();
    const bridge = await createBridge({}, { pair: false, now: () => now });
    const code = bridge.code();
    now += 10 * 60_000;
    expect((await pair(bridge, code)).body.error.code).toBe("pairing_code_inactive");
    bridge.type("pair");
    expect((await pair(bridge, bridge.code())).status).toBe(200);
  });

  it("ends a code after five wrong attempts", async () => {
    const bridge = await createBridge({}, { pair: false });
    for (let attempt = 0; attempt < 5; attempt++)
      expect((await pair(bridge, "nonsense")).body.error.code).toBe("pairing_code_wrong");
    expect((await pair(bridge, bridge.code())).body.error.code).toBe("pairing_code_inactive");
  });

  it("forgets one pairing alone, and all of them with the file", async () => {
    const bridge = await createBridge();
    const first = bridge.token();
    bridge.type("pair");
    const second = (await pair(bridge, bridge.code())).body.token;
    expect((await bridge.api("DELETE", "/bridge/pairing")).status).toBe(200);
    expect(await listStatus(bridge)).toBe(401);
    bridge.setToken(second);
    expect(first).not.toBe(second);
    expect(await listStatus(bridge)).toBe(200);
    rmSync(path.join(bridge.folder, "bridge.json"));
    expect(await listStatus(bridge)).toBe(401);
  });

  it("refuses web pages whatever their token, and allows extensions", async () => {
    const bridge = await createBridge();
    for (const origin of ["https://aper.run", "http://localhost:5173", "null", "HTTPS://A.B"])
      expect(await listStatus(bridge, { Origin: origin }), origin).toBe(403);
    expect(await listStatus(bridge, { Origin: "chrome-extension://abc" })).toBe(200);
    expect(await listStatus(bridge)).toBe(200);
  });

  it("refuses a Host that is not its own address", async () => {
    const bridge = await createBridge();
    const { port } = new URL(bridge.address);
    expect(await statusFor(bridge, { Host: `127.0.0.1:${port}` })).toBe(200);
    for (const host of [`evil.example:${port}`, `localhost:${port}`, "127.0.0.1"])
      expect(await statusFor(bridge, { Host: host }), host).toBe(403);
  });

  it("answers an unknown address and a body that is too large", async () => {
    const bridge = await createBridge();
    for (const route of ["/bridge/nope", "/other/start-all", "/bridge/servers/a/start/x"])
      expect((await bridge.api("POST", route)).status, route).toBe(404);
    const label = "x".repeat(100_000);
    expect((await bridge.api("POST", "/bridge/pair", { code: "1", label })).status).toBe(413);
  });

  it("explains a damaged pairing file", async () => {
    const bridge = await createBridge();
    writeFileSync(path.join(bridge.folder, "bridge.json"), "{");
    const { status, body } = await bridge.api("GET", "/bridge/servers");
    expect(status).toBe(500);
    expect(body.error.code).toBe("pairings_unreadable");
  });

  it.skipIf(process.platform === "win32")(
    "closes its folder and files to other users",
    async () => {
      const bridge = await createBridge({ one: scriptedServer() });
      const mode = (file: string) => (statSync(file).mode & 0o777).toString(8);
      expect(mode(bridge.folder)).toBe("700");
      // The harness wrote this one with ordinary permissions.
      expect(mode(bridge.configPath)).toBe("600");
      expect(mode(path.join(bridge.folder, "bridge.json"))).toBe("600");
    },
  );
});
