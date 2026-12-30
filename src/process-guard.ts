import { eachLine } from "./each-line.ts";
import { endProcessTree } from "./process-tree.ts";

/**
 * A small process beside the bridge that ends the servers if the bridge is killed and cannot.
 * It learns each server's process from its input, which closes when the bridge is gone.
 */
const running = new Set<number>();
eachLine(process.stdin, (line) => {
  const pid = Number(line.slice(1));
  if (line.startsWith("+")) running.add(pid);
  else running.delete(pid);
});
process.stdin.on("end", () => {
  void Promise.all([...running].map((pid) => endProcessTree(pid))).then(() => process.exit());
});
