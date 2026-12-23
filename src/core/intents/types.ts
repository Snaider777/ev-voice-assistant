/** A tool chosen by a precise rule, before asking the model. */
export interface ToolIntent {
  name: string;
  args: unknown;
  /** Tried when the first one finds nothing: "abre Blender" may be a file or an app. */
  fallback?: { name: string; args: unknown };
  /** The user wants the result explained by the model, not read as it is: "resume https://…". */
  explain?: true;
  /** Asked before running, whatever the risk: EV can only do part of what was said. */
  question?: string;
}

export interface IntentContext {
  now?: Date;
  timeZone?: string;
}
