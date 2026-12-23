import { streamFromChat } from "./http.js";
import { LLMError, type ChatRequest, type ChatResponse, type LLMProvider } from "./types.js";

/** Tries the primary provider and then the others, in order (§21). A provider that just failed rests for a while. */
export class FallbackLLMProvider implements LLMProvider {
  private restingUntil = new Map<LLMProvider, number>();
  private last: LLMProvider;

  constructor(private providers: LLMProvider[], private restMs = 60_000) {
    if (providers.length === 0) throw new Error("FallbackLLMProvider needs at least one provider");
    this.last = providers[0]!;
  }

  /** Name of the provider that gave the last answer, so the UI never shows the wrong engine. */
  get name(): string {
    return this.last.name;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const ready = this.providers.filter((p) => (this.restingUntil.get(p) ?? 0) <= Date.now());
    let firstError: unknown;
    for (const provider of ready.length > 0 ? ready : this.providers) {
      let spoke = false;
      const onToken = request.onToken && ((t: string) => ((spoke = true), request.onToken!(t)));
      try {
        const res = await provider.chat({ ...request, onToken });
        this.restingUntil.delete(provider);
        this.last = provider;
        return res;
      } catch (e) {
        // Part of an answer may already be spoken: starting over would repeat it
        if (!(e instanceof LLMError) || e.code === "ABORTED" || spoke) throw e;
        firstError ??= e;
        // A bad answer is about this question, not about the provider's health
        if (e.code !== "BAD_RESPONSE") this.restingUntil.set(provider, Date.now() + this.restMs);
      }
    }
    throw firstError;
  }

  stream(request: ChatRequest): AsyncIterable<string> {
    return streamFromChat((r) => this.chat(r), request);
  }

  prewarm(signal?: AbortSignal): Promise<boolean> {
    return prewarmLLM(this.providers[0]!, signal);
  }
}

/** Loads the model ahead of the first question when the provider supports it. Never throws. */
export async function prewarmLLM(provider: LLMProvider, signal?: AbortSignal): Promise<boolean> {
  const warm = (provider as LLMProvider & { prewarm?(signal?: AbortSignal): Promise<boolean> }).prewarm;
  return warm ? warm.call(provider, signal) : true;
}
