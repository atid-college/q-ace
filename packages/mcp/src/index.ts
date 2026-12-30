import { serveStdio } from './jsonrpc.js';
import { INSTRUCTIONS, Workspace } from './tools.js';

export { AgentBridge } from './bridge.js';
export { serveStdio, SUPPORTED_PROTOCOLS, type McpHandlers, type ToolDef, type ToolResult } from './jsonrpc.js';
export { INSTRUCTIONS, TOOLS, Workspace, type WorkspaceOptions } from './tools.js';

export interface McpServerOptions {
  cwd: string;
  version: string;
  headed?: boolean;
}

/** Runs the Q-Ace MCP server on stdin/stdout until the client disconnects. */
export async function runMcpServer(opts: McpServerOptions): Promise<void> {
  const workspace = new Workspace({ cwd: opts.cwd, ...(opts.headed ? { headed: true } : {}) });
  try {
    await serveStdio({ name: 'q-ace', version: opts.version, instructions: INSTRUCTIONS }, workspace);
  } finally {
    await workspace.close();
  }
}
