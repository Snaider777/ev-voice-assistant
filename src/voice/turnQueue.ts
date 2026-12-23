export class TurnAbortedError extends Error {
  constructor(readonly reason: "cancelled" | "timeout") {
    super(reason === "timeout" ? "TURN_TIMEOUT" : "TURN_CANCELLED");
    this.name = "TurnAbortedError";
  }
}

export interface Turn {
  id: string;
  signal: AbortSignal;
}

/**
 * Runs one turn at a time, in order, so answers never cross and "soy Sam" applies before the next request.
 * abort() releases the queue at once, even when the running work ignores its signal.
 */
export class TurnQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private active: AbortController | null = null;
  private waiting = 0;
  private generation = 0;
  private counter = 0;

  constructor(private readonly timeoutMs = 240_000) {}

  isBusy(): boolean {
    return this.active !== null || this.waiting > 0;
  }

  run<T>(work: (turn: Turn) => Promise<T>): Promise<T> {
    const generation = this.generation;
    this.waiting++;
    const result = this.tail.then(() => {
      this.waiting--;
      if (generation !== this.generation) throw new TurnAbortedError("cancelled");
      return this.execute(work);
    });
    this.tail = result.catch(() => {});
    return result;
  }

  /** Cancels the running turn and drops the ones waiting. False when there was nothing to cancel. */
  abort(): boolean {
    if (!this.isBusy()) return false;
    this.generation++;
    this.active?.abort(new TurnAbortedError("cancelled"));
    return true;
  }

  /** Resolves when nothing is running or waiting. */
  async idle(): Promise<void> {
    while (this.isBusy()) await this.tail;
  }

  private async execute<T>(work: (turn: Turn) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    this.active = controller;
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(new TurnAbortedError("timeout")), this.timeoutMs);
    try {
      const running = work({ id: `turn-${++this.counter}`, signal });
      const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      return await Promise.race([running, aborted]);
    } catch (e) {
      // The work may fail with its own error because of the abort
      throw signal.aborted ? signal.reason : e;
    } finally {
      clearTimeout(timer);
      this.active = null;
    }
  }
}
