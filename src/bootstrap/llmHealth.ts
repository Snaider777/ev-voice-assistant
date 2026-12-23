import { prewarmLLM } from "../providers/llm/index.js";
import { LLMError, type ChatRequest, type ChatResponse, type LLMProvider } from "../providers/llm/types.js";

const RETRY_MS = 60_000;

/** Remembers whether the model answers, so the window can say it before the user asks something. */
export class LLMHealth implements LLMProvider {
  ready = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly inner: LLMProvider,
    private readonly onChange: () => void,
  ) {}

  get name(): string {
    return this.inner.name;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    try {
      const res = await this.inner.chat(request);
      this.set(true);
      return res;
    } catch (e) {
      // A cancelled request or one odd answer says nothing about the service
      if (!(e instanceof LLMError) || (e.code !== "ABORTED" && e.code !== "BAD_RESPONSE")) this.set(false);
      throw e;
    }
  }

  /** Loads the model now and tries again every minute while it does not respond. `mock` is never ready. */
  start(): void {
    if (this.inner.name === "mock") return;
    const check = async () => {
      if (!this.ready) this.set(await prewarmLLM(this.inner));
    };
    void check();
    this.timer = setInterval(() => void check(), RETRY_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private set(ready: boolean): void {
    if (ready === this.ready) return;
    this.ready = ready;
    this.onChange();
  }
}
