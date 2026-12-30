import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { BridgeError } from "./bridge-error.ts";
import { serverFolder, type ServerDefinition } from "./server-config-file.ts";
import { visibleText } from "./visible-text.ts";

export interface ResolvedProgram {
  readonly file: string;
  readonly args: readonly string[];
}

const EXTENSIONS = [".com", ".exe", ".bat", ".cmd"];
const isBatchFile = (file: string): boolean => /\.(?:bat|cmd)$/iu.test(file);

/** Every line of a wrapper that only prepares its call. One with any other line is not a wrapper. */
const WRAPPER_LINE =
  /^\s*@?(?:|echo off|goto start|:find_dp0|set dp0=%~dp0|exit \/b|:start|setlocal|call :find_dp0|if exist "(?:%~dp0|%dp0%)\\node\.exe" \(|set "_prog=(?:%dp0%\\)?node(?:\.exe)?"|\) else \(|\)|set pathext=%pathext:;\.js;=;%|if not defined node_path \(|set "node_path=[^"]*")\s*$/iu;
/** `"%_prog%" [flags] "%dp0%\script" %*` for a script, `"%dp0%\tool.exe" %*` for a program. */
const WRAPPER_CALL =
  /^\s*@?(?:endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & )?(?:("%_prog%"|node(?:\.exe)?|"%~dp0\\node\.exe")\s+((?:-[\w=:.-]+\s+)*))?"(?:%~dp0|%dp0%)\\([^"%]+)"\s+%\*\s*$/iu;

/** The user's environment with the entry's on top. Windows ignores the case of the names. */
export function serverEnvironment(env: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [name, value] of Object.entries(env)) {
    if (process.platform === "win32")
      for (const key of Object.keys(merged))
        if (key.toUpperCase() === name.toUpperCase()) delete merged[key];
    merged[name] = value;
  }
  return merged;
}

/**
 * What to start for an entry, without a shell. Only Windows needs this: there the commands that
 * npm and pnpm install are batch files, which run only in `cmd.exe`, and that reads arguments its
 * own way. The program behind such a file is started instead.
 */
export function resolveProgram(
  definition: ServerDefinition,
  env: NodeJS.ProcessEnv,
): ResolvedProgram {
  const { command, args } = definition;
  if (process.platform !== "win32") return { file: command, args };
  if (/^(?:.*[\\/])?cmd(?:\.exe)?$/iu.test(command) && args[0]?.toLowerCase() === "/c" && args[1]) {
    // Any other use of `cmd` runs as written: the user chose that shell.
    const inner = findProgram(args[1], definition, env);
    const program = inner && isBatchFile(inner) ? programBehind(inner, args.slice(2)) : null;
    if (program) return program;
  }
  const file = findProgram(command, definition, env);
  if (file === null) throw programNotFound(command);
  if (!isBatchFile(file)) {
    refuseLineBreaks(file, args); // Some Node installers put a program in the place of npx.cmd.
    return { file, args };
  }
  const program = programBehind(file, args);
  if (program) return program;
  throw new BridgeError(
    "batch_file_refused",
    `${visibleText(file)} is a batch file, which cannot receive arguments safely. Use the program it starts as the command instead.`,
  );
}

export const programNotFound = (command: string): BridgeError =>
  new BridgeError(
    "program_not_found",
    `Cannot find the program "${visibleText(command)}". Is it installed, and does its name work in this window?`,
  );

function findProgram(
  command: string,
  definition: ServerDefinition,
  env: NodeJS.ProcessEnv,
): string | null {
  const pathVariable = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  const folders = /[\\/]/u.test(command)
    ? [serverFolder(definition)]
    : (env[pathVariable ?? ""] ?? "").split(";").map((folder) => folder.replaceAll('"', ""));
  const extensions = EXTENSIONS.includes(path.extname(command).toLowerCase()) ? [""] : EXTENSIONS;
  for (const folder of folders)
    for (const extension of extensions) {
      const file = path.resolve(folder, command + extension);
      if (folder !== "" && existsSync(file)) return file;
    }
  return null;
}

/** npm runs what it fetched in a shell of its own, which cuts an argument at a line break. */
function refuseLineBreaks(file: string, args: readonly string[]): void {
  const { name } = path.parse(file);
  if (!/^(?:npm|npx)$/iu.test(name) || !args.some((argument) => /[\r\n]/u.test(argument))) return;
  throw new BridgeError(
    "line_break_refused",
    `An argument to ${name} holds a line break. On Windows, npm would drop everything after it.`,
  );
}

/** The program a batch file of npm or pnpm starts, or null for any other batch file. */
function programBehind(file: string, args: readonly string[]): ResolvedProgram | null {
  const folder = path.dirname(file);
  const npm = /^(npm|npx)\.cmd$/iu.exec(path.basename(file))?.[1]?.toLowerCase();
  if (npm) {
    const script = path.join(folder, "node_modules", "npm", "bin", `${npm}-cli.js`);
    if (existsSync(script)) {
      refuseLineBreaks(file, args);
      return { file: process.execPath, args: [script, ...args] };
    }
  }
  const calls = readFileSync(file, "utf8")
    .split(/\r?\n/u)
    .filter((line) => !WRAPPER_LINE.test(line))
    .map((line) => WRAPPER_CALL.exec(line));
  const call = calls.at(-1);
  if (!call || calls.includes(null)) return null;
  const [, node, flags = "", relative] = call;
  const target = path.resolve(folder, relative!);
  if (!node) return /\.(?:exe|com)$/iu.test(target) ? { file: target, args } : null;
  return {
    file: process.execPath,
    args: [...flags.split(/\s+/u).filter(Boolean), target, ...args],
  };
}
