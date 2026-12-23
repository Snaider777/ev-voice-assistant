import type { EVTool, ToolContext, ToolResult } from "./types.js";

export class ToolRegistry {
  private tools = new Map<string, EVTool<unknown, unknown>>();

  register<I, O>(tool: EVTool<I, O>): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool already registered: ${tool.name}`);
    }
    this.tools.set(tool.name, tool as unknown as EVTool<unknown, unknown>);
  }

  get(name: string): EVTool<unknown, unknown> | undefined {
    return this.tools.get(name);
  }

  list(): EVTool<unknown, unknown>[] {
    return [...this.tools.values()];
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  async execute<I>(name: string, input: I, context?: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        success: false,
        tool: name,
        error: { code: "TOOL_NOT_FOUND", message: `Tool not found: ${name}` },
      };
    }

    const parsed = tool.inputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false,
        tool: name,
        error: {
          code: "INVALID_INPUT",
          message: `Invalid input for tool ${name}`,
          details: parsed.error.flatten(),
        },
      };
    }

    try {
      const result = await tool.execute(parsed.data as unknown, context);
      return result;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return {
        success: false,
        tool: name,
        error: { code: "TOOL_EXECUTION_ERROR", message },
      };
    }
  }
}
