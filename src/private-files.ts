import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";

/** Creates the folder, or closes an existing one to other users. Windows keeps its own rules. */
export function openPrivateFolder(folder: string): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(folder, 0o700);
}

/** The file's text, or null when there is no file. */
export function readPrivateFile(path: string): string | null {
  if (!existsSync(path)) return null;
  if (process.platform !== "win32") chmodSync(path, 0o600);
  return readFileSync(path, "utf8").replace(/^\uFEFF/u, "");
}

/** Replaces the file in one step, so a reader or a power cut never meets half of it. */
export function writePrivateFile(path: string, text: string): void {
  // The user may keep the file elsewhere behind a link, which must survive.
  const target = existsSync(path) ? realpathSync(path) : path;
  const draft = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(draft, text, { mode: 0o600, flush: true });
    renameSync(draft, target);
  } catch (error) {
    rmSync(draft, { force: true });
    throw error;
  }
}
