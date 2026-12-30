import { spawn, spawnSync } from "node:child_process";

/**
 * Ends a process and everything it started. Windows gives no chance to clean up. Elsewhere the
 * server is asked first, so it can close what it left in a session of its own, such as a browser.
 */
export async function endProcessTree(pid: number, graceMs = 2_000): Promise<void> {
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const options = { stdio: "ignore", windowsHide: true } as const;
      const taskkill = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], options);
      taskkill.on("error", () => resolve()).on("exit", () => resolve());
    });
    return;
  }
  // A server leads a process group. What left the group is found by its parents.
  const targets = [-pid, ...descendants(pid)];
  const signalAll = (signal: NodeJS.Signals | 0): boolean =>
    targets.map((target) => signalProcess(target, signal)).includes(true);
  signalAll("SIGTERM");
  for (let waited = 0; waited < graceMs; waited += 50) {
    if (!signalAll(0)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  signalAll("SIGKILL");
}

function signalProcess(target: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(target, signal);
  } catch {
    return false;
  }
}

function descendants(pid: number): number[] {
  const { stdout } = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  const processes = (stdout ?? "").split("\n").map((line) => line.trim().split(/\s+/u).map(Number));
  const found = [pid];
  for (const parent of found)
    for (const [child, itsParent] of processes) if (itsParent === parent) found.push(child!);
  return found.slice(1);
}
