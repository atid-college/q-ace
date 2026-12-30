import { createRequire } from 'node:module';

/** The published version of the q-ace package, read from its package.json. */
export const VERSION = (createRequire(import.meta.url)('../package.json') as { version: string }).version;
