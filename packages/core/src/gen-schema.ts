import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Suite } from './schema.js';

// Writes schemas/suite.schema.json, used by editors (VS Code yaml extension) for auto-completion.
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'schemas', 'suite.schema.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(z.toJSONSchema(Suite, { io: 'input' }), null, 2) + '\n', 'utf8');
console.log(`wrote ${out}`);
