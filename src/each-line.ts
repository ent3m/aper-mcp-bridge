import type { Readable } from "node:stream";

/**
 * Splits at \n only. `readline` also splits at U+2028, which the strings of a JSON message may
 * contain.
 */
export function eachLine(stream: Readable, onLine: (line: string) => void): void {
  let rest: string[] = [];
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    const [head, ...lines] = chunk.split("\n");
    rest.push(head!);
    for (const line of lines) {
      onLine(rest.join("").replace(/\r$/u, ""));
      rest = [line];
    }
  });
  stream.on("end", () => {
    const last = rest.join("");
    if (last !== "") onLine(last);
  });
}
