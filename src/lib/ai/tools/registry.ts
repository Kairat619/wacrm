import { CRM_TOOLS } from './crm-tools';
import { PRODUCT_TOOLS } from './product-tools';
import { validateToolInput } from './schema';
import {
  toolError,
  type AgentTool,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from './types';

/** Every tool the agent may call. Messaging tools arrive in Phase 2/6. */
export const AGENT_TOOLS: readonly AgentTool[] = [
  ...PRODUCT_TOOLS,
  ...CRM_TOOLS,
];

const BY_NAME = new Map(AGENT_TOOLS.map((t) => [t.name, t]));

/** Provider-neutral definitions, in a fixed order (keeps prompt caches warm). */
export function toolDefinitions(): ToolDefinition[] {
  return AGENT_TOOLS.map(({ name, description, inputSchema, kind }) => ({
    name,
    description,
    inputSchema,
    kind,
  }));
}

/**
 * Run one tool call the model asked for. `rawInput` is what the provider
 * returned: an already-parsed object or a JSON string. Validates against
 * the tool's schema, executes, records the call in `ctx.state.toolCalls`,
 * and never throws: every failure becomes an error result the model can
 * read and act on.
 */
export async function executeToolCall(
  name: string,
  rawInput: unknown,
  ctx: ToolContext
): Promise<ToolResult> {
  const started = Date.now();
  let input: unknown = rawInput;
  let result: ToolResult;

  const tool = BY_NAME.get(name);
  if (!tool) {
    result = toolError('unknown_tool', `There is no tool named ${name}.`);
  } else {
    if (typeof rawInput === 'string') {
      try {
        input = rawInput.trim() ? JSON.parse(rawInput) : {};
      } catch {
        input = undefined;
      }
    }
    const checked = validateToolInput(tool.inputSchema, input);
    if (!checked.ok) {
      result = toolError(
        'invalid_input',
        `Invalid arguments: ${checked.errors.join('; ')}`
      );
    } else {
      try {
        result = await tool.execute(checked.value, ctx);
      } catch (err) {
        console.error(`[ai agent] tool ${name} threw:`, err);
        result = toolError('internal', 'The tool failed. Do not retry it.');
      }
    }
  }

  ctx.state.toolCalls.push({
    name,
    input,
    ok: result.ok,
    ...(result.ok ? { output: result.data } : { error: result.error }),
    durationMs: Date.now() - started,
  });
  return result;
}
