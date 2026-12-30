import { createHash, randomBytes, randomInt } from "node:crypto";
import { BridgeError } from "./bridge-error.ts";
import { readPrivateFile, writePrivateFile } from "./private-files.ts";

const CODE_LIFETIME_MS = 10 * 60_000;
const CODE_ATTEMPTS = 5;

interface Pairing {
  readonly tokenHash: string;
  readonly label: string;
  readonly pairedAt: string;
}

const hash = (token: string): string => createHash("sha256").update(token).digest("hex");
const isPairing = (value: unknown): value is Pairing =>
  typeof (value as Pairing | null)?.tokenHash === "string";

/**
 * Which browsers may use the bridge. `bridge.json` holds only hashes and is read for every
 * request, so deleting it ends every pairing at once.
 */
export class Pairings {
  readonly #path: string;
  readonly #now: () => number;
  #code: { digits: string; expiresAt: number; attempts: number } | null = null;

  constructor(path: string, now: () => number = Date.now) {
    this.#path = path;
    this.#now = now;
  }

  isEmpty(): boolean {
    return this.#read().length === 0;
  }

  /** A new code for the terminal. It replaces the one before. */
  createCode(): string {
    const digits = String(randomInt(1_000_000)).padStart(6, "0");
    this.#code = { digits, expiresAt: this.#now() + CODE_LIFETIME_MS, attempts: CODE_ATTEMPTS };
    return `${digits.slice(0, 3)}-${digits.slice(3)}`;
  }

  /** Trades the code for a token, which only the caller ever holds. */
  pair(code: string, label: string): string {
    if (!this.#code || this.#now() >= this.#code.expiresAt)
      throw new BridgeError(
        "pairing_code_inactive",
        'No code is active. Type "pair" in the bridge\'s window for a new one.',
      );
    if (code.replace(/[\s-]/gu, "") !== this.#code.digits) {
      if (--this.#code.attempts === 0) this.#code = null;
      throw new BridgeError("pairing_code_wrong", "This is not the code in the bridge's window.");
    }
    const token = randomBytes(32).toString("base64url");
    const pairedAt = new Date(this.#now()).toISOString();
    this.#write([...this.#read(), { tokenHash: hash(token), label, pairedAt }]);
    this.#code = null;
    return token;
  }

  accepts(token: string): boolean {
    // The hash of a guess says nothing about the token, so an ordinary comparison leaks nothing.
    const tokenHash = hash(token);
    return this.#read().some((pairing) => pairing.tokenHash === tokenHash);
  }

  forget(token: string): void {
    const tokenHash = hash(token);
    this.#write(this.#read().filter((pairing) => pairing.tokenHash !== tokenHash));
  }

  #read(): Pairing[] {
    const text = readPrivateFile(this.#path);
    if (text === null) return [];
    try {
      const { pairings } = JSON.parse(text) as { pairings: unknown };
      if (Array.isArray(pairings) && pairings.every(isPairing)) return pairings;
    } catch {
      // Reported below, as any other content that is not the bridge's.
    }
    throw new BridgeError(
      "pairings_unreadable",
      `${this.#path} is damaged. Delete it, then pair Aper again.`,
    );
  }

  #write(pairings: readonly Pairing[]): void {
    writePrivateFile(this.#path, `${JSON.stringify({ pairings }, null, 2)}\n`);
  }
}
