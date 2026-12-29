import type { McpConfig } from './config.js';
import type { SpendGuard } from './guard.js';
import type { Payer } from './x402.js';

export interface ToolContext {
  config: McpConfig;
  payer: Payer;
  guard: SpendGuard;
}

/** Uniform MCP text result (bigint-safe). */
export function textResult(data: unknown): { content: { type: 'text'; text: string }[] } {
  const text =
    typeof data === 'string'
      ? data
      : JSON.stringify(data, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2);
  return { content: [{ type: 'text', text }] };
}
