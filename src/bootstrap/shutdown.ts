export interface ShutdownStep {
  name: string;
  run: () => unknown;
}

/** Runs every step once, in order. A step that fails or hangs never blocks the exit. */
export function createShutdown(
  steps: ShutdownStep[],
  exit: (code: number) => void,
  onError: (name: string, error: unknown) => void,
  stepTimeoutMs = 3000,
): () => Promise<void> {
  let running: Promise<void> | null = null;
  return () =>
    (running ??= (async () => {
      for (const step of steps) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            Promise.resolve(step.run()),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), stepTimeoutMs); }),
          ]);
        } catch (e) {
          onError(step.name, e);
        } finally {
          clearTimeout(timer);
        }
      }
      exit(0);
    })());
}
