import { describe, expect, it } from "vite-plus/test";
import {
  createBridge,
  openSession,
  post,
  scriptedServer,
  until,
  wait,
  type Protocol,
} from "./bridge-harness.ts";

describe.concurrent.each<Protocol>(["modern", "legacy"])("a %s server", (protocol) => {
  const start = async (servers: Record<string, unknown> = {}) => {
    const bridge = await createBridge({ one: scriptedServer({ PROTOCOL: protocol }), ...servers });
    await bridge.startServer("one");
    return bridge;
  };

  it("lists and calls, passing what it does not know unchanged", async () => {
    const bridge = await start();
    const { client, errors } = await bridge.connect("one");
    expect(client.getProtocolEra()).toBe(protocol);
    expect((await client.listTools()).tools.map(({ name }) => name)).toContain("echo");
    const text = "line\nbreak \u2028 \u00fcber \ud83d\ude00";
    const result = await client.callTool({ name: "echo", arguments: { text } });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify({ text }) }]);
    expect(result._meta).toMatchObject({ "test.example/unknown": { kept: true } });
    await expect(client.request({ method: "prompts/get", params: { name: "x" } })).rejects.toThrow(
      "Method not found",
    );
    expect(errors).toEqual([]);
  });

  it("holds no request open after connecting and listing", async () => {
    const bridge = await start();
    const { client, errors, openRequests, report } = await bridge.connect("one");
    await client.listTools();
    await wait(200);
    expect(openRequests()).toBe(0);
    expect(client.getServerCapabilities()).toEqual({
      tools: {},
      resources: {},
      experimental: { "test.example/kept": { listChanged: "not a list" } },
    });
    expect(errors).toEqual([]);
    expect((await report()).methods).not.toContain("subscriptions/listen");
  });

  it("shows a tool the server adds in the next listing", async () => {
    const bridge = await start();
    const { client, call, errors } = await bridge.connect("one");
    await client.listTools();
    await call("add_tool", { name: "added_later" });
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toContain("added_later");
    expect(errors).toEqual([]);
  });

  it("refuses what would stay open or change the server for every client", async () => {
    const bridge = await start();
    const { report } = await bridge.connect("one");
    const session = protocol === "legacy" ? await openSession(bridge, "one") : undefined;
    const methods = ["subscriptions/listen", "logging/setLevel", "resources/subscribe"];
    for (const method of methods) {
      const [answer] = await (await post(bridge, "one", { id: 9, method }, { session })).messages();
      expect(answer).toMatchObject({ id: 9, error: { code: -32601 } });
    }
    const listening = await bridge.api("GET", "/servers/one/mcp", undefined, {
      ...(session ? { "Mcp-Session-Id": session } : {}),
    });
    expect(listening.status).toBe(405);
    const received = (await report()).methods;
    for (const method of methods) expect(received).not.toContain(method);
  });

  it("keeps the progress and results of two clients apart", async () => {
    const bridge = await start();
    const counted = await Promise.all(
      ["a", "b"].map(async (tag) => {
        const { call, errors } = await bridge.connect("one");
        const seen: unknown[] = [];
        const onprogress = ({
          message,
          progress,
        }: object & { message?: string; progress: number }) => seen.push(`${message}${progress}`);
        // Both clients number their requests alike, so the IDs and tokens collide.
        const text = await call("count", { tag, steps: 4 }, { onprogress });
        return { text, seen, errors };
      }),
    );
    expect(counted).toEqual(
      ["a", "b"].map((tag) => ({
        text: `counted ${tag}`,
        seen: [1, 2, 3, 4].map((step) => `${tag}${step}`),
        errors: [],
      })),
    );
  });

  it("cancels the call of one client and lets the other finish", async () => {
    const bridge = await start();
    const [first, second] = [await bridge.connect("one"), await bridge.connect("one")];
    const stop = new AbortController();
    const cancelled = first.call("count", { tag: "a", steps: 500 }, { signal: stop.signal });
    const finished = second.call("count", { tag: "b", steps: 20 });
    await wait(100);
    stop.abort();
    await expect(cancelled).rejects.toThrow();
    expect(await finished).toBe("counted b");
    await until(async () => (await second.report()).cancelled.length > 0);
    expect((await second.report()).cancelled).toEqual(["a"]);
    expect(first.errors).toEqual([]);
  });

  it.each([
    ["answered", { action: "accept", content: { ok: true } }],
    ["declined", { action: "decline" }],
  ])("brings a question to the client, %s", async (_, answer) => {
    const bridge = await start();
    const asked: string[] = [];
    const { call, errors } = await bridge.connect("one", {
      onQuestion: (message) => {
        asked.push(message);
        return answer;
      },
    });
    expect(JSON.parse(await call("ask", { tag: "a" }))).toEqual(answer);
    expect(asked).toEqual(["Question of a"]);
    expect(errors).toEqual([]);
  });

  it("goes on when another server crashes, and says which one stopped", async () => {
    const bridge = await start({ two: scriptedServer({ PROTOCOL: protocol }) });
    await bridge.startServer("two");
    const [one, two] = [await bridge.connect("one"), await bridge.connect("two")];
    const counting = one.call("count", { tag: "a", steps: 20 });
    await expect(two.call("quit", { code: 3 })).rejects.toThrow("stopped before it answered");
    expect(await counting).toBe("counted a");
    await until(async () => (await bridge.state("two")).state === "exited");
    expect(await bridge.state("two")).toMatchObject({ exitCode: 3 });
    const { status, body } = await bridge.api("POST", "/servers/two/mcp", {});
    expect(status).toBe(503);
    expect(body.error).toMatchObject({ code: "server_not_running", state: "exited", exitCode: 3 });
    expect(bridge.screen()).toContain('"two" stopped by itself (exit code 3).');
    await bridge.startServer("two");
    expect(await (await bridge.connect("two")).call("echo", { x: 1 })).toBe('{"x":1}');
  });
});
