import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { resolveProgram, serverEnvironment } from "./program-resolution.ts";
import { testFolder } from "../tests/test-folder.ts";

const windows = process.platform === "win32";
const ARGUMENTS = [
  "plain", "", " ", "two words", 'a "quoted" word', '"', "a&b", "a|b", "<a>", "%PATH%", "%", "!PATH!",
  "a^b", "^", "$(echo x)", "`echo x`", "$HOME", "C:\\folder\\", "a b\\", '\\"', "it's", "*", "~",
  ";,=()", "\u00fcber \u65e5\u672c\u8a9e \ud83d\ude00", "--flag=x y", "-y",
]; // prettier-ignore
const WITH_LINE_BREAKS = [...ARGUMENTS, "a\nb", "a\r\nb"];

/** Both as the tools write them, for a script and for a program. */
const npmWrapper = (call: string) => `@ECHO off\r
GOTO start\r
:find_dp0\r
SET dp0=%~dp0\r
EXIT /b\r
:start\r
SETLOCAL\r
CALL :find_dp0\r
${call}`;
const npmScript = (target: string, prog = "node") =>
  npmWrapper(`\r
IF EXIST "%dp0%\\${prog}.exe" (\r
  SET "_prog=%dp0%\\${prog}.exe"\r
) ELSE (\r
  SET "_prog=${prog}"\r
  SET PATHEXT=%PATHEXT:;.JS;=;%\r
)\r
\r
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r
`);
const pnpmScript = (target: string) => `@SETLOCAL\r
@IF NOT DEFINED NODE_PATH (\r
  @SET "NODE_PATH=C:\\a\\node_modules"\r
) ELSE (\r
  @SET "NODE_PATH=C:\\a\\node_modules;%NODE_PATH%"\r
)\r
@IF EXIST "%~dp0\\node.exe" (\r
  "%~dp0\\node.exe"  "%~dp0\\${target}" %*\r
) ELSE (\r
  @SET PATHEXT=%PATHEXT:;.JS;=;%\r
  node  "%~dp0\\${target}" %*\r
)\r
`;

let folder = "";
let bin = "";
beforeAll(() => {
  // The space is deliberate: most Windows user folders have one somewhere.
  folder = testFolder("aper mcp bridge test-");
  bin = path.join(folder, "node_modules", ".bin");
  const tool = path.join(folder, "node_modules", "dump");
  mkdirSync(bin, { recursive: true });
  mkdirSync(tool);
  writeFileSync(
    path.join(tool, "dump.js"),
    "#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n",
    { mode: 0o755 },
  );
  writeFileSync(path.join(folder, "package.json"), '{"name":"root","private":true}');
  writeFileSync(
    path.join(tool, "package.json"),
    '{"name":"dump","version":"1.0.0","bin":"dump.js"}',
  );
  if (!windows) {
    symlinkSync("../dump/dump.js", path.join(bin, "dump"));
    return;
  }
  const files = {
    "dump.cmd": npmScript("..\\dump\\dump.js"),
    "dump-pnpm.cmd": pnpmScript("..\\dump\\dump.js"),
    "dump-flags.cmd": npmScript("..\\dump\\dump.js").replace(
      '"%_prog%"  ',
      '"%_prog%" --no-warnings ',
    ),
    "dump-exe.cmd": npmWrapper('"%dp0%\\copied.exe"   %*\r\n'),
    "dump-exe-pnpm.cmd": '@"%~dp0\\copied.exe"   %*\r\n',
    "python-tool.cmd": npmScript("..\\dump\\dump.py", "python"),
    "own.cmd": '@echo off\r\nset KEY=1\r\nnode "%~dp0\\..\\dump\\dump.js" %*\r\n',
    "own.bat": "@echo off\r\necho hello\r\n",
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(bin, name), text);
  copyFileSync(process.execPath, path.join(bin, "copied.exe"));
});

const resolve = (command: string, args: string[]) => {
  const inherited = process.env.PATH ?? "";
  const env = serverEnvironment({ PATH: `${bin}${path.delimiter}${inherited}` });
  return { ...resolveProgram({ command, args, env: {}, cwd: folder }, env), env };
};
const run = (command: string, args: string[]) => {
  const { file, args: resolved, env } = resolve(command, args);
  const { stdout, stderr } = spawnSync(file, resolved, { cwd: folder, env, encoding: "utf8" });
  if (!stdout) throw new Error(stderr);
  return JSON.parse(stdout.trim().split("\n").at(-1)!) as unknown;
};
const DUMP = "console.log(JSON.stringify(process.argv.slice(1)))";

describe("arguments arrive as written", () => {
  it("through a program", () => {
    expect(run(process.execPath, ["-e", DUMP, "--", ...WITH_LINE_BREAKS])).toEqual(
      WITH_LINE_BREAKS,
    );
  });

  it("through a command npm installed", () => {
    expect(run("dump", WITH_LINE_BREAKS)).toEqual(WITH_LINE_BREAKS);
  });

  it("through npx", { timeout: 30_000 }, () => {
    expect(run("npx", ["--offline", "dump", ...ARGUMENTS])).toEqual(ARGUMENTS);
  });
});

describe.runIf(windows)("commands on Windows", () => {
  it("runs cmd /c npx without the shell", { timeout: 30_000 }, () => {
    const args = ["--offline", "dump", ...ARGUMENTS];
    expect(run("cmd", ["/c", "npx", ...args])).toEqual(ARGUMENTS);
    expect(resolve("cmd.exe", ["/C", "npx.cmd", "x"])).toMatchObject(
      (({ file, args: found }) => ({ file, args: found }))(resolve("npx", ["x"])),
    );
  });

  it.each(["dump", "dump.cmd", "dump-pnpm", "dump-flags"])("starts the script of %s", (command) => {
    expect(resolve(command, []).file).toBe(process.execPath);
    expect(run(command, WITH_LINE_BREAKS)).toEqual(WITH_LINE_BREAKS);
    expect(run("cmd", ["/c", command, ...WITH_LINE_BREAKS])).toEqual(WITH_LINE_BREAKS);
  });

  it.each(["dump-exe", "dump-exe-pnpm"])("starts the program of %s", (command) => {
    expect(resolve(command, []).file).toBe(path.join(bin, "copied.exe"));
    const args = ["-e", DUMP, "--", ...WITH_LINE_BREAKS];
    expect(run(command, args)).toEqual(WITH_LINE_BREAKS);
    expect(run("cmd", ["/c", command, ...args])).toEqual(WITH_LINE_BREAKS);
  });

  it.each(["own", "own.bat", "python-tool"])("refuses the batch file %s", (command) => {
    expect(() => resolve(command, ["x"])).toThrow("is a batch file");
    expect(() => resolve(command, ["x"])).toThrow(path.join(bin, command.split(".")[0]!));
  });

  it("runs cmd as written for anything else", () => {
    for (const args of [["/c", "own", "x"], ["/c", "echo hello"], ["/k"]])
      expect(resolve("cmd", args)).toMatchObject({
        file: expect.stringMatching(/\\cmd\.exe$/iu),
        args,
      });
  });

  it("refuses a line break to npx, which npm would cut off", () => {
    for (const text of ["a\nb", "a\rb"]) {
      expect(() => resolve("npx", ["dump", text])).toThrow("holds a line break");
      expect(() => resolve("cmd", ["/c", "npm", "exec", text])).toThrow("holds a line break");
    }
  });

  it("refuses a line break to an npx that is a program", () => {
    copyFileSync(process.execPath, path.join(bin, "npx.exe"));
    try {
      expect(() => resolve("npx", ["a\nb"])).toThrow("holds a line break");
    } finally {
      rmSync(path.join(bin, "npx.exe"));
    }
  });

  it("names a missing program", () => {
    expect(() => resolve("aper-no-such-program", [])).toThrow("Cannot find the program");
  });

  it("replaces a variable whatever its case", () => {
    const env = serverEnvironment({ pAtH: "x" });
    expect(Object.keys(env).filter((key) => key.toUpperCase() === "PATH")).toEqual(["pAtH"]);
  });
});
