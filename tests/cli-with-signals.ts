/** Runs the command and raises the signal a test sends, since Windows cannot send one. */
process.on("message", (signal: NodeJS.Signals) => process.emit(signal));
process.channel?.unref();
await import("../src/cli.ts");
