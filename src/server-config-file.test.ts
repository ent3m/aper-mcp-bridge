import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { jsonErrorPosition } from "./json-error-position.ts";
import { ServerConfigFile } from "./server-config-file.ts";
import { testFolder } from "../tests/test-folder.ts";

const definition = { command: "x", args: ["a"], env: { K: "v" } };
function configFile(text?: string) {
  const file = path.join(testFolder(), "mcp.json");
  if (text !== undefined) writeFileSync(file, text);
  return { file: new ServerConfigFile(file), text: () => readFileSync(file, "utf8"), path: file };
}

describe("mcp.json", () => {
  it("is created empty once", () => {
    const { file, text } = configFile();
    expect(file.create()).toBe(true);
    expect(JSON.parse(text())).toEqual({ mcpServers: {} });
    expect(file.create()).toBe(false);
  });

  it("keeps other entries and unknown fields when a server is added, changed or removed", () => {
    const {
      file,
      text,
      path: target,
    } = configFile(
      '\uFEFF{"$schema":"s","mcpServers":{"b":{"command":"b","x":12345678901234567890,"y":1.0},"a":{"url":"u"}},"z":[null]}',
    );
    file.save("__proto__", definition);
    file.save("b", definition);
    expect(file.remove("a")).toBe(true);
    expect(file.remove("toString")).toBe(false);
    expect(text().replace(/\s/gu, "")).toBe(
      '{"$schema":"s","mcpServers":{"b":{"command":"x","args":["a"],"env":{"K":"v"},"x":12345678901234567890,"y":1.0},"__proto__":{"command":"x","args":["a"],"env":{"K":"v"}}},"z":[null]}',
    );
    expect(file.read().servers.get("__proto__")).toEqual(definition);
    expect(readdirSync(path.dirname(target))).toEqual(["mcp.json"]);
  });

  it("is left alone when it is not valid JSON, and the message quotes nothing of it", () => {
    const broken = '{\n  "mcpServers": {\n    "a": { "env": { "KEY": "secret" "B": 1 } }\n  }\n}';
    const { file, text } = configFile(broken);
    for (const use of [() => file.read(), () => file.save("b", definition), () => file.remove("a")])
      expect(use).toThrow("mcp.json is not valid JSON: the error is at line 3, column 37.");
    expect(text()).toBe(broken);
  });

  it.each(["[]", "1", '{"mcpServers":[]}', '{"mcpServers":5}'])("refuses %s", (text) => {
    expect(() => configFile(text).file.read()).toThrow("must hold an object");
  });

  it("skips what it cannot run, with the reason", () => {
    const { file } = configFile(
      JSON.stringify({
        mcpServers: {
          good: { command: "x", disabled: true },
          "": { command: "x" },
          "..": { command: "x" },
          remote: { type: "http", url: "https://example.com" },
          args: { command: "x", args: "y" },
          nul: { command: "x\0" },
          text: "x",
        },
      }),
    );
    const { servers, skipped } = file.read();
    expect([...servers]).toEqual([["good", { command: "x", args: [], env: {} }]]);
    expect([...skipped.keys()]).toEqual(["", "..", "remote", "args", "nul", "text"]);
  });
});

it.each([
  ["", "line 1, column 1"],
  ['{"a":1,}', "line 1, column 8"],
  ['{\n"a": tru\n}', "line 2, column 6"],
  ['["a", "b\nc"]', "line 1, column 7"],
  ['{"a":[1,2}', "line 1, column 10"],
  ['{"a":1} x', "line 1, column 9"],
  ["// note\n{}", "line 1, column 1"],
])("finds the error in %j", (text, position) => {
  expect(() => JSON.parse(text)).toThrow();
  expect(jsonErrorPosition(text)).toBe(position);
});
