import type { Readable, Writable } from 'node:stream';

/** Protocol versions this server can speak (newest first). The client's choice is used when we know it. */
export const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
}

export interface ServerInfo {
  name: string;
  version: string;
  instructions?: string;
}

export interface McpHandlers {
  tools: ToolDef[];
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

interface Request {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const ERR = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603 };

/**
 * A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0). It implements only what Q-Ace needs:
 * initialize, ping, tools/list and tools/call. Nothing is ever written to stdout except protocol messages.
 */
export function serveStdio(
  info: ServerInfo,
  handlers: McpHandlers,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Promise<void> {
  const send = (msg: unknown) => void output.write(JSON.stringify(msg) + '\n');
  const reply = (id: Request['id'], result: unknown) => send({ jsonrpc: '2.0', id: id ?? null, result });
  const fail = (id: Request['id'], code: number, message: string) => send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  // Tool calls share one browser, so they run strictly one after another.
  let queue: Promise<void> = Promise.resolve();

  const handle = async (req: Request): Promise<void> => {
    const isNotification = req.id === undefined;
    try {
      switch (req.method) {
        case 'initialize': {
          const asked = typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : '';
          reply(req.id, {
            protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
            capabilities: { tools: {} },
            serverInfo: { name: info.name, version: info.version },
            ...(info.instructions ? { instructions: info.instructions } : {}),
          });
          return;
        }
        case 'ping':
          reply(req.id, {});
          return;
        case 'tools/list':
          reply(req.id, { tools: handlers.tools });
          return;
        case 'tools/call': {
          const name = req.params?.name;
          if (typeof name !== 'string' || !handlers.tools.some((t) => t.name === name)) {
            fail(req.id, ERR.invalidParams, `Unknown tool: ${String(name)}`);
            return;
          }
          const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
          let result: ToolResult;
          try {
            result = await handlers.callTool(name, args);
          } catch (e) {
            result = { text: (e as Error).message, isError: true };
          }
          reply(req.id, { content: [{ type: 'text', text: result.text }], ...(result.isError ? { isError: true } : {}) });
          return;
        }
        default:
          if (!isNotification) fail(req.id, ERR.methodNotFound, `Method not found: ${req.method}`);
      }
    } catch (e) {
      if (!isNotification) fail(req.id, ERR.internal, (e as Error).message);
    }
  };

  return new Promise<void>((resolve) => {
    let buffer = '';
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg: Request;
        try {
          msg = JSON.parse(line) as Request;
        } catch {
          fail(null, ERR.parse, 'Parse error');
          continue;
        }
        if (msg === null || typeof msg !== 'object' || typeof msg.method !== 'string') {
          // Responses to requests we never send, or garbage: ignore quietly.
          if (msg && typeof msg === 'object' && 'id' in msg && !('result' in msg) && !('error' in msg)) {
            fail(msg.id, ERR.invalidRequest, 'Invalid request');
          }
          continue;
        }
        const m = msg;
        queue = queue.then(() => handle(m));
      }
    });
    input.on('end', () => void queue.then(resolve));
    input.on('close', () => void queue.then(resolve));
  });
}
