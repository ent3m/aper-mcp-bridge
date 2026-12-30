import { describe, expect, it } from "vite-plus/test";
import {
  createBridge,
  openSession,
  post,
  scriptedServer,
  until,
  wait,
  type BridgeHarness,
} from "./bridge-harness.ts";

const callTool = (id: number, name: string, args: object) => ({
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

async function start(options: { now?: () => number } = {}): Promise<BridgeHarness> {
  const bridge = await createBridge({ one: scriptedServer({ PROTOCOL: "legacy" }) }, options);
  await bridge.startServer("one");
  return bridge;
}

describe.concurrent("one legacy process for many clients", () => {
  it("initializes once, with the same offer whichever client comes first", async () => {
    const bridge = await start();
    const first = await bridge.connect("one"); // Offers no elicitation.
    // A reload leaves its session behind; another tab opens one beside it.
    const reloaded = await bridge.connect("one", { onQuestion: () => ({ action: "decline" }) });
    const { initializeParams, methods } = await reloaded.report();
    expect(initializeParams).toHaveLength(1);
    expect(initializeParams[0].capabilities).toEqual({ elicitation: { form: {}, url: {} } });
    expect(methods.filter((method: string) => method === "notifications/initialized")).toHaveLength(
      1,
    );
    expect(await first.call("echo", { x: 1 })).toBe('{"x":1}');
  });

  it("declines a question while two calls run", async () => {
    const bridge = await start();
    const asked: string[] = [];
    const onQuestion = (message: string) => {
      asked.push(message);
      return { action: "accept", content: { ok: true } };
    };
    const [first, second] = [
      await bridge.connect("one", { onQuestion }),
      await bridge.connect("one", { onQuestion }),
    ];
    const counting = second.call("count", { tag: "b", steps: 15 });
    expect(JSON.parse(await first.call("ask", { tag: "a", delay: 50 }))).toEqual({
      action: "decline",
    });
    await counting;
    expect(asked).toEqual([]);
  });

  it("declines a question of a call whose tab is gone, though another tab calls", async () => {
    const bridge = await start();
    const session = await openSession(bridge, "one", {});
    const tab = new AbortController();
    const { signal } = tab;
    await post(bridge, "one", callTool(5, "ask", { tag: "gone", delay: 300 }), { session, signal });
    tab.abort();
    const asked: string[] = [];
    const other = await bridge.connect("one", {
      onQuestion: (message) => {
        asked.push(message);
        return { action: "accept" };
      },
    });
    await other.call("count", { tag: "b", steps: 25 });
    expect(asked).toEqual([]);
    expect((await other.report()).answers).toEqual({ gone: { action: "decline" } });
    // The server ended that call, so the next question has one call to belong to.
    await other.call("ask", { tag: "b" });
    expect(asked).toEqual(["Question of b"]);
  });

  it("declines at once when the tab closes with its question open", async () => {
    const bridge = await start();
    const session = await openSession(bridge, "one", { form: {} });
    const tab = new AbortController();
    const { signal } = tab;
    await post(bridge, "one", callTool(5, "ask", { tag: "gone" }), { session, signal });
    await wait(100);
    tab.abort();
    const { report } = await bridge.connect("one");
    await until(async () => (await report()).answers.gone);
    expect((await report()).answers).toEqual({ gone: { action: "decline" } });
  });

  it.each([
    ["offers no questions", undefined],
    ["accepts only addresses", { url: {} }],
  ])("declines a form when the client %s", async (_, elicitation) => {
    const bridge = await start();
    const session = await openSession(bridge, "one", elicitation);
    const answer = await post(bridge, "one", callTool(5, "ask", { tag: "a" }), { session });
    const messages = await answer.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0].result.content[0].text).toBe('{"action":"decline"}');
  });

  it("ignores another session's cancellation and answer", async () => {
    const bridge = await start();
    const [mine, other] = [
      await openSession(bridge, "one", {}),
      await openSession(bridge, "one", {}),
    ];
    const counting = await post(bridge, "one", callTool(7, "count", { tag: "a", steps: 15 }), {
      session: mine,
    });
    const cancel = { method: "notifications/cancelled", params: { requestId: 7 } };
    expect((await post(bridge, "one", cancel, { session: other })).status).toBe(202);
    const messages = await counting.messages();
    expect(messages.at(-1)).toMatchObject({
      id: 7,
      result: { content: [{ text: "counted a" }] },
    });
    expect((await (await bridge.connect("one")).report()).cancelled).toEqual([]);
  });

  /** A call that goes on after its cancellation and asks later, while `session` runs a call. */
  async function askAfterCancelling(bridge: BridgeHarness, session: string, other: string) {
    const ask = callTool(5, "ask", { tag: "cancelled", delay: 300 });
    await post(bridge, "one", ask, { session: other });
    const params = { requestId: 5 };
    await post(bridge, "one", { method: "notifications/cancelled", params }, { session: other });
    const count = callTool(6, "count", { tag: "b", steps: 30 });
    return (await post(bridge, "one", count, { session })).messages();
  }

  it("declines a question of a cancelled call while another session calls", async () => {
    const bridge = await start();
    const [mine, other] = [
      await openSession(bridge, "one", {}),
      await openSession(bridge, "one", {}),
    ];
    const messages = await askAfterCancelling(bridge, mine, other);
    expect(messages.map(({ method }: { method?: string }) => method)).toEqual([undefined]);
    const { report } = await bridge.connect("one");
    expect((await report()).answers).toEqual({ cancelled: { action: "decline" } });
    // The server has ended that call, so the next question is certain again.
    const asked: string[] = [];
    const { call } = await bridge.connect("one", {
      onQuestion: (message) => {
        asked.push(message);
        return { action: "accept" };
      },
    });
    expect(JSON.parse(await call("ask", { tag: "b" }))).toEqual({ action: "accept" });
    expect(asked).toEqual(["Question of b"]);
  });

  it("brings the question to the session that cancelled and calls again", async () => {
    const bridge = await start();
    const asked: string[] = [];
    const { call } = await bridge.connect("one", {
      onQuestion: (message) => {
        asked.push(message);
        return { action: "accept", content: { ok: true } };
      },
    });
    const stop = new AbortController();
    const cancelled = call("ask", { tag: "a", delay: 5_000 }, { signal: stop.signal });
    await wait(100);
    stop.abort();
    await expect(cancelled).rejects.toThrow();
    expect(JSON.parse(await call("ask", { tag: "again" }))).toMatchObject({ action: "accept" });
    expect(asked).toEqual(["Question of again"]);
  });

  it("counts a cancelled call for a minute when the server never answers it", async () => {
    let now = 0;
    const bridge = await start({ now: () => now });
    const session = await openSession(bridge, "one", {});
    const asked: string[] = [];
    const { call } = await bridge.connect("one", {
      onQuestion: (message) => {
        asked.push(message);
        return { action: "accept" };
      },
    });
    // A cancelled count never answers.
    await post(bridge, "one", callTool(5, "count", { tag: "a", steps: 500 }), { session });
    const params = { requestId: 5 };
    await post(bridge, "one", { method: "notifications/cancelled", params }, { session });
    now += 59_000;
    expect(JSON.parse(await call("ask", { tag: "early" }))).toEqual({ action: "decline" });
    now += 1_000;
    expect(JSON.parse(await call("ask", { tag: "late" }))).toEqual({ action: "accept" });
    expect(asked).toEqual(["Question of late"]);
  });

  it("answers an ended, an unused and an unknown session with 404", async () => {
    let now = 0;
    const bridge = await start({ now: () => now });
    const list = { id: 2, method: "tools/list" };
    const status = async (session: string) => {
      const answer = await post(bridge, "one", list, { session });
      await answer.messages(); // Until it ends, the session is in use.
      return answer.status;
    };
    const [ended, unused] = [await openSession(bridge, "one"), await openSession(bridge, "one")];
    expect(await status(ended)).toBe(200);
    await bridge.api("DELETE", "/servers/one/mcp", undefined, { "Mcp-Session-Id": ended });
    expect(await status(ended)).toBe(404);
    expect(await status(unused)).toBe(200);
    now += 2 * 60 * 60_000;
    expect(await status(unused)).toBe(404);
    expect(await status("unknown")).toBe(404);
    expect((await post(bridge, "one", list)).status).toBe(400);
  });

  it("gives clients a 404 after the server was started again", async () => {
    const bridge = await start();
    const session = await openSession(bridge, "one");
    await bridge.api("POST", "/bridge/servers/one/stop");
    const list = { id: 2, method: "tools/list" };
    expect((await post(bridge, "one", list, { session })).status).toBe(503);
    await bridge.startServer("one");
    expect((await post(bridge, "one", list, { session })).status).toBe(404);
  });
});
