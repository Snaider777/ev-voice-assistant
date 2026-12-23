import readline from "node:readline";
import { interruptionKind } from "../voice/interruption.js";
import type { Conversation } from "../voice/conversation.js";
import { isCloseCommand } from "../voice/transcript.js";

export interface ReplOptions {
  conversation: Pick<Conversation, "handleTyped" | "idle" | "close">;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

/** Terminal input. Lines run in order; "para", "cancela" and, at the keyboard, "salir" do not wait. Closing the input ends EV. */
export function startRepl({ conversation, input = process.stdin, output = process.stdout }: ReplOptions): { stop(): void } {
  const rl = readline.createInterface({ input, output });
  let queue: Promise<unknown> = Promise.resolve();
  let stopped = false;
  let closed = false;
  const prompt = () => {
    if (!closed) rl.prompt();
  };
  const run = (work: () => Promise<void>) => {
    queue = queue.then(work).catch(() => {}).then(prompt);
  };

  rl.setPrompt("> ");
  rl.on("line", (line) => {
    const text = line.trim();
    if (!text) return prompt();
    if (interruptionKind(text)) return void conversation.handleTyped(text).then(prompt);
    const leaves = /^(?:salir|exit|quit)$/i.test(text);
    // Redirected input arrives all at once, so there "salir" waits for the answers before it
    if ((leaves || isCloseCommand(text)) && (input as NodeJS.ReadStream).isTTY) return void conversation.close();
    run(() => (leaves ? conversation.close() : conversation.handleTyped(text)));
  });
  rl.on("close", () => {
    closed = true;
    if (stopped) return;
    // Redirected input ends before the answers are ready
    run(async () => {
      await conversation.idle();
      await conversation.close();
    });
  });
  prompt();

  return {
    stop() {
      stopped = true;
      rl.close();
    },
  };
}
