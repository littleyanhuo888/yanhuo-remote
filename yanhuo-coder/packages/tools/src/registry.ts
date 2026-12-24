import { errorMessage } from "../../shared/src/index";
import { validateToolInput, ToolInputValidationError } from "./schema";
import type { RegisteredTool, ToolDefinition, ToolExecutionContext, ToolExecutionResult, ToolHandler } from "./types";

const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

function assertPlainSchema(schema: Record<string, unknown>, toolName: string): void {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error(`tool ${toolName} has an invalid input schema`);
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly aliasToName = new Map<string, string>();

  register(definition: ToolDefinition, handler: ToolHandler): void {
    if (!definition || typeof definition !== "object") throw new Error("tool definition is required");
    if (typeof handler !== "function") throw new Error(`tool ${definition.name || "<unknown>"} handler is required`);
    const name = definition.name;
    if (!TOOL_NAME_PATTERN.test(name)) throw new Error(`invalid tool name: ${name}`);
    if (this.tools.has(name) || this.aliasToName.has(name)) throw new Error(`duplicate tool name or alias: ${name}`);
    assertPlainSchema(definition.inputSchema, name);

    const aliases: string[] = [];
    for (const alias of definition.aliases ?? []) {
      if (!TOOL_NAME_PATTERN.test(alias)) throw new Error(`invalid alias ${alias} for tool ${name}`);
      if (alias === name || aliases.includes(alias)) continue;
      if (this.tools.has(alias) || this.aliasToName.has(alias)) {
        throw new Error(`tool alias conflicts with an existing tool: ${alias}`);
      }
      aliases.push(alias);
    }

    const registered: RegisteredTool = {
      name,
      definition: { ...definition, aliases },
      handler,
      aliases,
    };
    this.tools.set(name, registered);
    for (const alias of aliases) this.aliasToName.set(alias, name);
  }

  registerAll(entries: Array<[ToolDefinition, ToolHandler]>): void {
    for (const [definition, handler] of entries) this.register(definition, handler);
  }

  canonicalName(name: string): string | null {
    if (this.tools.has(name)) return name;
    return this.aliasToName.get(name) ?? null;
  }

  has(name: string): boolean {
    return this.canonicalName(name) !== null;
  }

  get(name: string): RegisteredTool | undefined {
    const canonical = this.canonicalName(name);
    return canonical ? this.tools.get(canonical) : undefined;
  }

  names(): string[] {
    return [...this.tools.keys()].sort();
  }

  aliases(): Record<string, string> {
    return Object.fromEntries([...this.aliasToName.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }

  list(): ToolDefinition[] {
    return this.definitions();
  }

  definitions(): ToolDefinition[] {
    return [...this.tools.values()]
      .map((tool) => ({ ...tool.definition, aliases: [...tool.aliases] }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async execute(name: string, input: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
    const tool = this.get(name);
    if (!tool) {
      return {
        output: `error: unknown tool: ${name}`,
        isError: true,
        metadata: { errorType: "unknown_tool", toolName: name },
      };
    }

    try {
      validateToolInput(input, tool.definition.inputSchema, tool.name);
      const result = await tool.handler(input, ctx);
      if (!result || typeof result.output !== "string") {
        throw new Error(`tool ${tool.name} returned an invalid result`);
      }
      return {
        ...result,
        metadata: {
          ...(result.metadata ?? {}),
          toolName: tool.name,
          ...(name !== tool.name ? { invokedAs: name } : {}),
        },
      };
    } catch (error) {
      const validation = error instanceof ToolInputValidationError;
      return {
        output: `error: ${errorMessage(error)}`,
        isError: true,
        metadata: {
          errorType: validation ? "invalid_input" : "tool_execution",
          toolName: tool.name,
          ...(name !== tool.name ? { invokedAs: name } : {}),
          ...(validation ? { issues: error.issues } : {}),
        },
      };
    }
  }
}
