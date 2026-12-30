import type { Readable, Writable } from "node:stream";
import { eachLine } from "./each-line.ts";
import { visibleText } from "./visible-text.ts";

const HELD_LINES = 500;

/**
 * The bridge's window. Callers pass outside text through `visibleText`; what servers write is
 * made visible here. While a question is open everything else waits, so nothing can push the
 * question away or pretend to be part of it.
 */
export class BridgeTerminal {
  /** Whether a person can answer. */
  readonly interactive: boolean;
  onCommand: (command: string) => void = () => {};
  readonly #output: Writable;
  #answer: ((answer: string) => void) | null = null;
  #held: string[] = [];
  #heldDropped = 0;

  constructor(input: Readable, output: Writable, interactive: boolean) {
    this.interactive = interactive;
    this.#output = output;
    if (!interactive) return;
    eachLine(input, (line) => {
      if (this.#answer) this.#answer(line);
      else this.onCommand(line.trim().toLowerCase());
    });
    input.on("end", () => this.#answer?.(""));
  }

  say(text: string): void {
    if (!this.#answer) {
      this.#output.write(`${text}\n`);
      return;
    }
    this.#held.push(text);
    if (this.#held.length > HELD_LINES) {
      this.#held.shift();
      this.#heldDropped++;
    }
  }

  /** One line a server wrote to stderr. Colors are left out rather than shown as codes. */
  serverLine(name: string, line: string): void {
    // eslint-disable-next-line no-control-regex
    const plain = line.replace(/\u001b\[[\d;]*m/gu, "").replace(/[\t\r]/gu, " ");
    this.say(`[${visibleText(name)}] ${visibleText(plain)}`);
  }

  /** Asks until the user answers or `signal` ends the question. Anything but yes is no. */
  async confirm(question: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    let abort = (): void => {};
    const answer = await new Promise<string>((resolve) => {
      this.#answer = resolve;
      abort = () => {
        this.#output.write("\n");
        resolve("");
      };
      signal.addEventListener("abort", abort, { once: true });
      this.#output.write(`${question} [y/N] `);
    });
    signal.removeEventListener("abort", abort);
    this.#answer = null;
    const held = this.#held;
    this.#held = [];
    if (this.#heldDropped > 0) held.unshift(`(${this.#heldDropped} earlier lines left out)`);
    this.#heldDropped = 0;
    for (const line of held) this.say(line);
    return !signal.aborted && /^\s*y(es)?\s*$/iu.test(answer);
  }
}
