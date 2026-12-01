import type { AppContext } from '../context.js';
import { fileTools } from './files.js';
import type { McpUser } from './oauth.js';
import { boardTools, type McpTool } from './tools.js';

export const allMcpTools: McpTool[] = [...boardTools, ...fileTools];

export function toolScope(tool: McpTool): 'board' | 'files' {
  return tool.scope ?? 'board';
}

export function availableMcpTools(scope: string): McpTool[] {
  const granted = new Set(scope.split(/\s+/).filter(Boolean));
  return allMcpTools.filter((tool) => granted.has(toolScope(tool)));
}

export async function executeMcpTool(
  ctx: AppContext,
  user: McpUser,
  scope: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const tool = availableMcpTools(scope).find((entry) => entry.name === name);
  if (!tool) throw new Error(`Strumento sconosciuto o non autorizzato: ${name}`);
  return await tool.run(ctx, user, args);
}
