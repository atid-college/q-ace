import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENTS, installAgent } from '../src/commands/agents.js';

const dirs: string[] = [];
const tmp = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), 'q-ace-agent-'))) - 1]!;
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('installAgent', () => {
  it('writes MCP config, a compile command and AGENTS.md for every agent', () => {
    for (const a of AGENTS) {
      const cwd = tmp();
      const r = installAgent(cwd, a);
      expect(r.created.length).toBeGreaterThanOrEqual(3);
      expect(readFileSync(join(cwd, 'AGENTS.md'), 'utf8')).toContain('q-ace');
    }
  });

  it('merges into an existing .mcp.json and is idempotent', () => {
    const cwd = tmp();
    writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
    installAgent(cwd, 'claude');
    const json = JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf8'));
    expect(Object.keys(json.mcpServers).sort()).toEqual(['other', 'q-ace']);
    const again = installAgent(cwd, 'claude');
    expect(again.created).toEqual([]);
    expect(again.updated).toEqual([]);
    expect(existsSync(join(cwd, '.claude', 'commands', 'q-ace-compile.md'))).toBe(true);
  });
});
