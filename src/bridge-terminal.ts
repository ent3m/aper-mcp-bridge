import type { Readable, Writable } from "node:stream";
import { eachLine } from "./each-line.ts";
import { visibleText } from "./visible-text.ts";

const HELD_LINES = 500;
/** An answer that comes sooner after its question does not count. */
const READING_MS = 1_000;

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
  readonly #readingMs: number;
  #inputEnded = false;

  constructor(input: Readable, output: Writable, interactive: boolean, readingMs = READING_MS) {
    this.interactive = interactive;
    this.#output = output;
    this.#readingMs = readingMs;
    if (!interactive) return;
    eachLine(input, (line) => {
      if (this.#answer) this.#answer(line);
      else this.onCommand(line.trim().toLowerCase());
    });
    input.on("end", () => {
      this.#inputEnded = true;
      this.#answer?.("");
    });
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
    let answer = await this.#ask(question, signal);
    while (answer.tooSoon && !signal.aborted) {
      this.#output.write("That answer came too soon after the question. Please read it again.\n");
      answer = await this.#ask(question, signal);
    }
    const held = this.#held;
    this.#held = [];
    if (this.#heldDropped > 0) held.unshift(`(${this.#heldDropped} earlier lines left out)`);
    this.#heldDropped = 0;
    this.#answer = null;
    for (const line of held) this.say(line);
    return !signal.aborted && /^\s*y(es)?\s*$/iu.test(answer.text);
  }

  /**
   * Shows the question and waits for a line. One that arrives before anyone could have read the
   * question was typed for whatever stood there before it, such as a proposal that Aper replaced.
   */
  #ask(question: string, signal: AbortSignal): Promise<{ text: string; tooSoon: boolean }> {
    return new Promise((resolve) => {
      const abort = (): void => {
        this.#output.write("\n");
        resolve({ text: "", tooSoon: false });
      };
      if (signal.aborted || this.#inputEnded) {
        resolve({ text: "", tooSoon: false });
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
      const shownAt = performance.now();
      this.#answer = (text) => {
        signal.removeEventListener("abort", abort);
        const tooSoon = !this.#inputEnded && performance.now() - shownAt < this.#readingMs;
        resolve({ text, tooSoon });
      };
      this.#output.write(`${question} [y/N] `);
    });
  }
}
