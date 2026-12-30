import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vite-plus/test";

const folders: string[] = [];
/** Registered by the importing test file. Hooks run in reverse, so its own ends come first. */
afterAll(() => {
  for (const folder of folders)
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A folder that is removed with the test file. */
export function testFolder(prefix = "aper-mcp-bridge-test-"): string {
  const folder = mkdtempSync(path.join(tmpdir(), prefix));
  folders.push(folder);
  return folder;
}
