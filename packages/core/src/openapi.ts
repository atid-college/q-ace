import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { Document, parse, YAMLMap } from 'yaml';
import { parseSuite, SuiteError } from './load.js';

/**
 * `q-ace from-openapi`: drafts API tests (`api:` steps) from an OpenAPI 3.x or Swagger 2.0 document. No LLM is involved.
 *
 * `q-ace compile` sends every API step to the real application, so:
 * - only GET operations are written unless the caller opts in to the others (`includeWrites`);
 * - nothing is made up: a request that cannot be filled from the document's examples and defaults is left out, with the reason;
 * - checks are limited to what the document states (success status, content type, required top-level JSON fields);
 * - authentication and secret-looking values are `${ENV}` placeholders, never copied from the document.
 *
 * The document is untrusted input. Text from it that Q-Ace would expand ("${NAME}", "{{name}}") is refused, so a document cannot
 * make a request carry an environment variable of its own choosing, and every placeholder name starts with `API_`. Only local
 * `$ref`s are followed.
 */

export const MAX_OPENAPI_CHARS = 5_000_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_VALUE_DEPTH = 6;
const MAX_BODY_CHARS = 20_000;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Json => (isObj(v) ? v : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const short = (s: string, max = 90) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
const own = (o: Json, key: string) => Object.prototype.hasOwnProperty.call(o, key);

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const OTHER_METHODS = ['head', 'options', 'trace'];
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Parameter and property names whose value is a secret: written as a `${API_...}` placeholder. */
const SECRET_NAME = /passw|passwd|^pass$|^pwd$|secret|token|api[-_]?key|authorization|credential|session[-_]?(id|key)|cookie|private[-_]?key|^key$/i;
/** Text that Q-Ace would expand at run time. */
const EXPANDS = /\$\{|\{\{/;

const envName = (...parts: string[]) => {
  const tail = parts
    .join('_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^(API_)+/, '');
  return `API_${tail || 'VALUE'}`;
};

export interface ApiOperation {
  /** "GET /pets/{petId}": identifies the operation in `only`. */
  key: string;
  method: Method;
  path: string;
  operationId?: string;
  summary?: string;
  tags: string[];
  /** Anything but GET: it may change data, so it is written only with `includeWrites`. */
  write: boolean;
  deprecated: boolean;
  /** Chosen by `only`, `apiTags` and `paths` (all operations when none is given). */
  selected: boolean;
  /** In the draft. */
  included: boolean;
  /** Why it cannot be written, whether it was chosen or not. */
  skip?: string;
  /** The request URL of the step, relative to the base URL. */
  url?: string;
  /** Environment variables the request needs. */
  env: string[];
  /** Choices made that the reader should know about. */
  notes: string[];
}

export interface FromOpenApiOptions {
  /** The document: JSON or YAML. */
  text: string;
  /** File name or address, used in comments. */
  source?: string;
  /** Address the document was downloaded from: relative server URLs are resolved against it. */
  documentURL?: string;
  suiteName?: string;
  /** http(s) address or `${ENV}` placeholder, replacing the document's server. Without a path it keeps the document's base path. */
  baseURL?: string;
  /** Extra suite tags, added after `from-openapi`. */
  tags?: string[];
  /** Only these operations, by key ("GET /pets") or operationId. */
  only?: string[];
  /** Only operations with one of these OpenAPI tags. */
  apiTags?: string[];
  /** Only these paths and what is below them; "*" matches any text. */
  paths?: string[];
  /** Also write POST, PUT, PATCH and DELETE operations. */
  includeWrites?: boolean;
}

export interface FromOpenApiResult {
  /** Empty when no operation could be written. */
  yaml: string;
  suiteName: string;
  title: string;
  /** Where the requests go: the suite's base URL plus the base path of every request. */
  baseURL: string;
  tests: number;
  operations: ApiOperation[];
  /** Environment variables the draft needs. */
  env: string[];
  warnings: string[];
}

/** Why one operation cannot be written. */
class Skip extends Error {}

interface Spec {
  doc: Json;
  swagger: boolean;
}

function readDocument(text: string): Spec {
  if (text.length > MAX_OPENAPI_CHARS) throw new Error(`The document is too long (${text.length} characters; the limit is ${MAX_OPENAPI_CHARS}).`);
  let doc: unknown;
  try {
    const clean = text.replace(/^﻿/, '');
    doc = clean.trimStart().startsWith('{') ? JSON.parse(clean) : parse(clean);
  } catch (e) {
    throw new Error(`The document is neither valid JSON nor valid YAML: ${(e as Error).message.split('\n')[0]}`);
  }
  if (!isObj(doc)) throw new Error('This is not an OpenAPI or Swagger document.');
  const swagger = String(doc.swagger ?? '').startsWith('2');
  if (!swagger && !/^3(\.|$)/.test(String(doc.openapi ?? ''))) {
    throw new Error('This is not an OpenAPI 3 or Swagger 2.0 document: it needs "openapi: 3.x" or "swagger: \'2.0\'".');
  }
  if (!isObj(doc.paths) || Object.keys(doc.paths).length === 0) throw new Error('The document lists no paths.');
  return { doc, swagger };
}

/** Follows local `$ref`s ("#/components/..."). Keys written next to `$ref` win over the target (OpenAPI 3.1). */
function deref(spec: Spec, node: unknown): Json {
  let cur = obj(node);
  const seen = new Set<string>();
  while (typeof cur.$ref === 'string') {
    const { $ref, ...siblings } = cur;
    const ref = $ref as string;
    if (!ref.startsWith('#/')) throw new Skip(`it uses a reference to another document (${short(oneLine(ref), 60)}), which is not fetched`);
    if (seen.has(ref)) throw new Skip(`the reference ${short(oneLine(ref), 60)} points back to itself`);
    seen.add(ref);
    let target: unknown = spec.doc;
    for (const raw of ref.slice(2).split('/')) {
      let key = raw;
      try {
        key = decodeURIComponent(raw);
      } catch {
        /* a "%" that is not an escape */
      }
      key = key.replace(/~1/g, '/').replace(/~0/g, '~');
      target = Array.isArray(target) ? target[Number(key)] : isObj(target) && own(target, key) ? target[key] : undefined;
    }
    if (!isObj(target)) throw new Skip(`the reference ${short(oneLine(ref), 60)} was not found`);
    cur = { ...target, ...siblings };
  }
  return cur;
}

interface Found {
  value: unknown;
  /** Set when the value is not an example or default but the first allowed value. */
  fromEnum?: boolean;
}

/** A value the schema itself states. */
function stated(schema: Json): Found | undefined {
  if (schema.example !== undefined) return { value: schema.example };
  if (Array.isArray(schema.examples) && schema.examples.length) return { value: schema.examples[0] };
  if (schema['x-example'] !== undefined) return { value: schema['x-example'] };
  if (schema.default !== undefined) return { value: schema.default };
  if (schema.const !== undefined) return { value: schema.const };
  if (Array.isArray(schema.enum) && schema.enum.length) return { value: schema.enum[0], fromEnum: schema.enum.length > 1 };
  return undefined;
}

/** `example` / `examples` of a parameter or media type object. */
function ownExample(spec: Spec, holder: Json): Found | undefined {
  if (holder.example !== undefined) return { value: holder.example };
  if (holder['x-example'] !== undefined) return { value: holder['x-example'] };
  for (const raw of Object.values(obj(holder.examples))) {
    const example = deref(spec, raw);
    if (example.value !== undefined) return { value: example.value };
  }
  return undefined;
}

/** A value built from a schema: what it states, or an object made of its required properties when each of those states one. */
function build(spec: Spec, node: unknown, depth = 0): Found | undefined {
  if (depth > MAX_VALUE_DEPTH) return undefined;
  const schema = deref(spec, node);
  const direct = stated(schema);
  if (direct) return direct;
  const parts = [schema, ...arr(schema.allOf).map((p) => deref(spec, p))];
  const properties = Object.assign({}, ...parts.map((p) => obj(p.properties))) as Json;
  const required = [...new Set(parts.flatMap((p) => arr(p.required).filter((x): x is string => typeof x === 'string')))];
  if (schema.type === 'array') {
    const item = build(spec, schema.items, depth + 1);
    return item ? { value: [item.value], ...(item.fromEnum ? { fromEnum: true } : {}) } : undefined;
  }
  if (required.length === 0) return undefined;
  const entries: Array<[string, unknown]> = [];
  let fromEnum = false;
  for (const name of required) {
    const property = deref(spec, properties[name]);
    if (property.readOnly === true) continue; // required only in responses
    const found = build(spec, property, depth + 1) ?? (SECRET_NAME.test(name) ? { value: '' } : undefined);
    if (!found) return undefined;
    fromEnum ||= found.fromEnum === true;
    entries.push([name, found.value]);
  }
  return { value: Object.fromEntries(entries), ...(fromEnum ? { fromEnum: true } : {}) };
}

/** Replaces secret-looking values by placeholders and refuses text that Q-Ace would expand. */
function safeValue(value: unknown, name: string, env: Set<string>, depth = 0): unknown {
  if (depth > MAX_VALUE_DEPTH * 2) throw new Skip('its example is nested too deeply');
  if (name && SECRET_NAME.test(name) && (typeof value === 'string' || typeof value === 'number')) {
    const variable = envName(name);
    env.add(variable);
    return `\${${variable}}`;
  }
  if (typeof value === 'string') {
    if (EXPANDS.test(value)) throw new Skip('an example in the document contains "${" or "{{", which Q-Ace would expand');
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((v) => safeValue(v, name, env, depth + 1));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, safeValue(v, k, env, depth + 1)]));
  return value;
}

// ---------- Base URL ----------

interface Base {
  /** "https://api.example.com" or "${BASE_URL}". */
  root: string;
  /** "" or "/v2": put before every path. */
  path: string;
}

const cleanBasePath = (path: string) => path.replace(/\/{2,}/g, '/').replace(/\/+$/, '');

/** The address written in the document; `root` is missing when the document gives only a path (or nothing usable). */
function documentBase(spec: Spec, documentURL: string | undefined, warnings: string[]): { root?: string; path: string } {
  let address: string;
  if (spec.swagger) {
    const schemes = arr(spec.doc.schemes).map(String);
    const host = str(spec.doc.host);
    const basePath = str(spec.doc.basePath);
    const fallbackScheme = documentURL ? new URL(documentURL).protocol.slice(0, -1) : 'https';
    const scheme = schemes.includes('https') ? 'https' : schemes.includes('http') ? 'http' : fallbackScheme;
    address = host ? `${scheme}://${host}${basePath}` : basePath || '/';
  } else {
    const servers = arr(spec.doc.servers).map(obj);
    const server = servers[0] ?? {};
    const variables = obj(server.variables);
    address = (str(server.url) || '/').replace(/\{([^{}]+)\}/g, (m, name: string) => {
      const value = obj(variables[name]).default;
      return value === undefined ? m : String(value);
    });
    if (servers.length > 1) warnings.push(`The document lists ${servers.length} servers; the first is used (${short(oneLine(str(server.url)), 80)}). Set the base URL to choose another.`);
  }
  if (EXPANDS.test(address) || /[{}\s\\]/.test(address)) {
    warnings.push(`The server address of the document cannot be used (${short(oneLine(address), 80)}).`);
    return { path: '' };
  }
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(address);
  try {
    const url = new URL(address, documentURL ?? 'http://relative.invalid/');
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { path: '' };
    const path = cleanBasePath(url.pathname);
    return url.hostname === 'relative.invalid' && !absolute ? { path } : { root: url.origin, path };
  } catch {
    warnings.push(`The server address of the document cannot be used (${short(oneLine(address), 80)}).`);
    return { path: '' };
  }
}

function resolveBase(spec: Spec, opts: FromOpenApiOptions, warnings: string[]): Base {
  const doc = documentBase(spec, opts.documentURL, warnings);
  const given = opts.baseURL?.trim();
  if (!given) {
    if (!doc.root) warnings.push('The document gives no full server address: the suite uses ${BASE_URL} (the host only, for example https://api.example.com).');
    return { root: doc.root ?? '${BASE_URL}', path: doc.path };
  }
  const m = /^(https?:\/\/[^/?#\s]+|\$\{[A-Za-z_][A-Za-z0-9_]*\})(\/[^?#\s]*)?$/i.exec(given);
  if (!m) throw new Error(`The base URL must be an http(s) address or a \${NAME} placeholder, optionally followed by a path; not "${given}".`);
  const path = cleanBasePath(m[2] ?? '');
  return { root: m[1]!, path: path || doc.path };
}

// ---------- Authentication ----------

interface Auth {
  headers: Array<[string, string]>;
  query: Array<[string, string]>;
  cookies: string[];
  env: string[];
}

type SchemeKind = 'token' | 'basic' | 'key';

function schemeKind(scheme: Json): SchemeKind | undefined {
  const type = str(scheme.type).toLowerCase();
  if (type === 'oauth2' || type === 'openidconnect') return 'token';
  if (type === 'basic') return 'basic';
  if (type === 'http') return str(scheme.scheme).toLowerCase() === 'bearer' ? 'token' : str(scheme.scheme).toLowerCase() === 'basic' ? 'basic' : undefined;
  return type === 'apikey' ? 'key' : undefined;
}

const DEFAULT_ENV: Record<SchemeKind, string> = { token: 'API_TOKEN', basic: 'API_BASIC_AUTH', key: 'API_KEY' };

function authFor(spec: Spec, operation: Json): Auth {
  const none: Auth = { headers: [], query: [], cookies: [], env: [] };
  const requirements = arr(operation.security ?? spec.doc.security).map(obj);
  // No requirement, or an empty one ("anonymous is allowed"): send nothing.
  if (requirements.length === 0 || requirements.some((r) => Object.keys(r).length === 0)) return none;
  const schemes = obj(spec.swagger ? spec.doc.securityDefinitions : obj(spec.doc.components).securitySchemes);
  const kinds = Object.values(schemes).map((s) => schemeKind(deref(spec, s)));
  const variable = (kind: SchemeKind, name: string) => (kinds.filter((k) => k === kind).length > 1 ? envName(DEFAULT_ENV[kind], name) : DEFAULT_ENV[kind]);

  let why = '';
  next: for (const requirement of requirements) {
    const auth: Auth = { headers: [], query: [], cookies: [], env: [] };
    for (const name of Object.keys(requirement)) {
      const scheme = own(schemes, name) ? deref(spec, schemes[name]) : {};
      const kind = schemeKind(scheme);
      const field = str(scheme.name);
      if (!kind || (kind === 'key' && (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(field) || EXPANDS.test(field)))) {
        why = `its authentication "${short(oneLine(name), 40)}" is not supported`;
        continue next;
      }
      const env = variable(kind, name);
      const value = `\${${env}}`;
      auth.env.push(env);
      if (kind === 'token') auth.headers.push(['Authorization', `Bearer ${value}`]);
      else if (kind === 'basic') auth.headers.push(['Authorization', `Basic ${value}`]);
      else if (scheme.in === 'query') auth.query.push([field, value]);
      else if (scheme.in === 'cookie') auth.cookies.push(`${field}=${value}`);
      else auth.headers.push([field, value]);
    }
    return auth;
  }
  throw new Skip(why || 'its authentication is not supported');
}

// ---------- Parameters and body ----------

interface Request {
  url: string;
  headers: Record<string, string>;
  json?: unknown;
}

/** One required parameter as the text(s) to send. Several texts mean "repeat the parameter". */
function parameterValue(spec: Spec, p: Json, where: string, env: Set<string>, notes: string[]): string[] {
  const name = str(p.name);
  const label = `${where} parameter "${short(oneLine(name), 40)}"`;
  if (SECRET_NAME.test(name)) {
    const variable = envName(name);
    env.add(variable);
    return [`\${${variable}}`];
  }
  if (!spec.swagger && p.content !== undefined) throw new Skip(`the ${label} uses "content", which is not supported`);
  const schema = spec.swagger ? p : deref(spec, p.schema);
  let found = ownExample(spec, p) ?? stated(schema);
  if (!found && schema.type === 'array') {
    const item = stated(deref(spec, schema.items));
    if (item) found = { ...item, value: [item.value] };
  }
  if (!found || found.value === null || found.value === '') throw new Skip(`the required ${label} has no example or default`);
  if (found.fromEnum) notes.push(`${label}: no example, so the first allowed value is used.`);
  const values = Array.isArray(found.value) ? found.value : [found.value];
  if (values.length === 0 || values.some((v) => v === null || (typeof v === 'object' && !(v instanceof Date)))) throw new Skip(`the ${label} needs a value that is not plain text`);
  const texts = values.map((v) => (v instanceof Date ? v.toISOString() : String(v)));
  if (texts.some((x) => EXPANDS.test(x))) throw new Skip('an example in the document contains "${" or "{{", which Q-Ace would expand');
  const repeat = where === 'query' && (spec.swagger ? p.collectionFormat === 'multi' : p.explode !== false && (p.style === undefined || p.style === 'form'));
  if (repeat) return texts;
  const separator = p.style === 'spaceDelimited' || p.collectionFormat === 'ssv' ? ' ' : p.style === 'pipeDelimited' || p.collectionFormat === 'pipes' ? '|' : ',';
  return [texts.join(separator)];
}

const encode = (v: string) => (/^\$\{API_[A-Z0-9_]+\}$/.test(v) ? v : encodeURIComponent(v));

const isJsonType = (type: string) => /^application\/([a-z0-9.+-]*\+)?json$/i.test(type);
const mediaType = (type: string) => type.split(';')[0]!.trim().toLowerCase();

function requestBody(spec: Spec, operation: Json, parameters: Json[], env: Set<string>, notes: string[]): { json?: unknown; type?: string } {
  let found: Found | undefined;
  let required: boolean;
  let type = 'application/json';
  if (spec.swagger) {
    if (parameters.some((p) => p.in === 'formData' && p.required === true)) throw new Skip('it needs form data, which is not supported');
    const body = parameters.find((p) => p.in === 'body');
    if (!body) return {};
    required = body.required === true;
    const consumes = arr(operation.consumes ?? spec.doc.consumes).map((x) => mediaType(String(x)));
    if (consumes.length && !consumes.some((x) => isJsonType(x) || x === '*/*')) {
      if (required) throw new Skip(`it needs a ${short(oneLine(consumes[0]!), 40)} body; only JSON is supported`);
      return {};
    }
    found = ownExample(spec, body) ?? build(spec, body.schema);
  } else {
    if (operation.requestBody === undefined) return {};
    const body = deref(spec, operation.requestBody);
    required = body.required === true;
    const content = obj(body.content);
    const key = Object.keys(content).find((k) => isJsonType(mediaType(k)));
    if (!key) {
      if (required) throw new Skip('it needs a body that is not JSON, which is not supported');
      return {};
    }
    type = mediaType(key);
    const media = obj(content[key]);
    found = ownExample(spec, media) ?? (media.schema === undefined ? undefined : build(spec, media.schema));
  }
  if (!found) {
    if (required) throw new Skip('it needs a request body, and the document has no example for it');
    notes.push('The optional request body is not sent: the document has no example for it.');
    return {};
  }
  if (found.fromEnum) notes.push('The request body uses the first allowed value where there is no example.');
  const json = safeValue(found.value, '', env);
  if ((JSON.stringify(json) ?? '').length > MAX_BODY_CHARS) throw new Skip('its example body is too large');
  return { json, type };
}

function request(spec: Spec, base: Base, path: string, item: Json, operation: Json, env: Set<string>, notes: string[]): Request {
  if (!path.startsWith('/') || path.startsWith('//') || /[\s\\?#]/.test(path) || EXPANDS.test(path)) throw new Skip('its path cannot be used as written');
  const merged = new Map<string, Json>();
  for (const raw of [...arr(item.parameters), ...arr(operation.parameters)]) {
    const p = deref(spec, raw);
    merged.set(`${str(p.in)} ${str(p.name)}`, p);
  }
  const parameters = [...merged.values()];
  const auth = authFor(spec, operation);
  for (const variable of auth.env) env.add(variable);
  const headers: Record<string, string> = Object.fromEntries(auth.headers);
  const query: Array<[string, string]> = [...auth.query];
  const cookies = [...auth.cookies];
  const sentByAuth = new Set([...auth.headers.map(([k]) => `header ${k.toLowerCase()}`), ...auth.query.map(([k]) => `query ${k.toLowerCase()}`)]);

  const filled = path.replace(/\{([^{}]*)\}/g, (_m, name: string) => {
    const p = parameters.find((x) => x.in === 'path' && x.name === name);
    if (!p) throw new Skip(`the path parameter "${short(oneLine(name), 40)}" is not declared`);
    if (p.style === 'matrix' || p.style === 'label') throw new Skip(`the path parameter "${short(oneLine(name), 40)}" uses the "${p.style}" style, which is not supported`);
    const value = parameterValue(spec, p, 'path', env, notes).join(',');
    if (value === '.' || value === '..') throw new Skip(`the path parameter "${short(oneLine(name), 40)}" has the value "${value}"`);
    return encode(value);
  });

  for (const p of parameters) {
    const where = str(p.in);
    const name = str(p.name);
    if (p.required !== true || !['query', 'header', 'cookie'].includes(where) || !name) continue;
    if (sentByAuth.has(`${where} ${name.toLowerCase()}`)) continue;
    // OpenAPI: these three are described elsewhere, never as parameters.
    if (where === 'header' && ['accept', 'content-type', 'authorization'].includes(name.toLowerCase())) continue;
    if (EXPANDS.test(name) || /[\r\n]/.test(name)) throw new Skip(`the name of a ${where} parameter cannot be used`);
    const values = parameterValue(spec, p, where, env, notes);
    if (where === 'query') for (const v of values) query.push([name, v]);
    else if (values.some((v) => /[\r\n]/.test(v))) throw new Skip(`the ${where} parameter "${short(oneLine(name), 40)}" has a value with a line break`);
    else if (where === 'header') headers[name] = values.join(',');
    else cookies.push(`${name}=${encode(values.join(','))}`);
  }
  if (cookies.length) headers.Cookie = cookies.join('; ');

  const body = requestBody(spec, operation, parameters, env, notes);
  if (body.type && body.type !== 'application/json') headers['Content-Type'] = body.type;
  const search = query.map(([k, v]) => `${encodeURIComponent(k)}=${encode(v)}`).join('&');
  return { url: `${base.path}${filled}${search ? `?${search}` : ''}`, headers, ...(body.json !== undefined ? { json: body.json } : {}) };
}

// ---------- Checks on the response ----------

interface Checks {
  status: number | '2xx';
  headers?: Record<string, string>;
  json?: Record<string, { exists: true }>;
}

/** Top-level fields the schema says every response has. */
function requiredFields(spec: Spec, node: unknown, depth = 0): string[] {
  if (depth > MAX_VALUE_DEPTH) return [];
  const schema = deref(spec, node);
  if (schema.nullable === true || (schema.type !== undefined && schema.type !== 'object')) return [];
  const properties = obj(schema.properties);
  const mine = arr(schema.required).filter((x): x is string => typeof x === 'string' && deref(spec, properties[x]).writeOnly !== true);
  return [...new Set([...mine, ...arr(schema.allOf).flatMap((p) => requiredFields(spec, p, depth + 1))])];
}

function checks(spec: Spec, operation: Json, notes: string[]): Checks {
  const responses = obj(operation.responses);
  const success = Object.keys(responses).filter((k) => /^2(\d\d|xx)$/i.test(k));
  if (success.length === 0) {
    notes.push('The document states no success status: any 2xx passes.');
    return { status: '2xx' };
  }
  const out: Checks = { status: success.length === 1 && /^\d+$/.test(success[0]!) ? Number(success[0]) : '2xx' };
  try {
    const described = success.map((code) => {
      const response = deref(spec, responses[code]);
      if (spec.swagger) {
        const types = response.schema === undefined ? [] : arr(operation.produces ?? spec.doc.produces).map((x) => mediaType(String(x)));
        return { code, types, schema: response.schema };
      }
      const content = obj(response.content);
      const types = Object.keys(content).map(mediaType);
      const json = Object.keys(content).find((k) => isJsonType(mediaType(k)));
      return { code, types, schema: json ? obj(content[json]).schema : undefined };
    });
    if (described.some((r) => r.code === '204')) return out;
    // One content type, the same for every success response; several JSON types still mean "JSON".
    const concrete = (types: string[]) => types.length > 0 && types.every((x) => !x.includes('*') && !EXPANDS.test(x));
    if (!described.every((r) => concrete(r.types))) return out;
    const all = [...new Set(described.flatMap((r) => r.types))];
    if (all.length === 1) out.headers = { 'content-type': all[0]! };
    else if (all.every(isJsonType)) out.headers = { 'content-type': 'json' };
    if (!all.every(isJsonType) || !described.every((r) => r.schema !== undefined)) return out;
    const sets = described.map((r) => requiredFields(spec, r.schema));
    const common = sets[0]!.filter((field) => sets.every((s) => s.includes(field)));
    const unusable = common.filter((field) => field.includes('.') || field === '');
    if (unusable.length) notes.push(`Required field(s) not checked (a "." in the name): ${unusable.map((x) => short(oneLine(x), 40)).join(', ')}.`);
    const fields = common.filter((field) => !unusable.includes(field));
    if (fields.length) out.json = Object.fromEntries(fields.map((field) => [field, { exists: true as const }]));
  } catch (e) {
    if (!(e instanceof Skip)) throw e;
    notes.push(`Only the status is fully checked: ${e.message}.`);
  }
  return out;
}

// ---------- The suite ----------

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const matchesPath = (path: string, filters: string[]) =>
  filters.some((f) => new RegExp(`^${f.replace(/\/+$/, '').split('*').map(escapeRe).join('.*')}(/.*)?$`, 'i').test(path));
const suiteTag = (t: string) => t.trim().replace(/^@/, '').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
const clean = (list: string[] | undefined) => (list ?? []).map((x) => x.trim()).filter(Boolean);

/** Lists the operations of a document and drafts the suite of the chosen ones. Nothing is sent or written anywhere. */
export function fromOpenApi(opts: FromOpenApiOptions): FromOpenApiResult {
  const spec = readDocument(opts.text);
  const warnings: string[] = [];
  const base = resolveBase(spec, opts, warnings);
  const only = clean(opts.only);
  const apiTags = clean(opts.apiTags).map((x) => x.toLowerCase());
  const paths = clean(opts.paths);
  const title = oneLine(str(obj(spec.doc.info).title));

  const operations: ApiOperation[] = [];
  const drafts = new Map<ApiOperation, { request: Request; checks: Checks }>();
  let other = 0;
  for (const [path, rawItem] of Object.entries(obj(spec.doc.paths))) {
    if (path.startsWith('x-')) continue;
    let item: Json;
    try {
      item = deref(spec, rawItem);
    } catch (e) {
      if (!(e instanceof Skip)) throw e;
      warnings.push(`${oneLine(path)}: ${e.message}.`);
      continue;
    }
    other += OTHER_METHODS.filter((m) => isObj(item[m])).length;
    for (const verb of METHODS) {
      if (!isObj(item[verb])) continue;
      const operation = item[verb] as Json;
      const method = verb.toUpperCase() as Method;
      const key = `${method} ${path}`;
      const tags = arr(operation.tags).map((x) => oneLine(String(x))).filter(Boolean);
      const operationId = str(operation.operationId);
      const env = new Set<string>();
      const notes: string[] = [];
      const op: ApiOperation = {
        key,
        method,
        path,
        ...(operationId ? { operationId } : {}),
        ...(str(operation.summary) ? { summary: short(oneLine(str(operation.summary))) } : {}),
        tags,
        write: method !== 'GET',
        deprecated: operation.deprecated === true,
        selected:
          (only.length === 0 || only.includes(key) || (operationId !== '' && only.includes(operationId))) &&
          (apiTags.length === 0 || tags.some((x) => apiTags.includes(x.toLowerCase()))) &&
          (paths.length === 0 || matchesPath(path, paths)),
        included: false,
        env: [],
        notes: [],
      };
      try {
        if (!opts.baseURL?.trim() && (item.servers !== undefined || operation.servers !== undefined)) {
          const mine = str(obj(arr(operation.servers ?? item.servers)[0]).url);
          if (mine !== str(obj(arr(spec.doc.servers)[0]).url)) throw new Skip('it has its own server address; give a base URL to write it anyway');
        }
        const draft = { request: request(spec, base, path, item, operation, env, notes), checks: checks(spec, operation, notes) };
        op.url = draft.request.url;
        op.env = [...env];
        op.notes = notes;
        op.included = op.selected && (!op.write || opts.includeWrites === true);
        if (op.included) drafts.set(op, draft);
      } catch (e) {
        if (!(e instanceof Skip)) throw e;
        op.skip = e.message;
      }
      operations.push(op);
    }
  }

  if (operations.length === 0) throw new Error('The document lists no GET, POST, PUT, PATCH or DELETE operation.');
  const unknown = only.filter((x) => !operations.some((o) => o.key === x || o.operationId === x));
  if (unknown.length) throw new Error(`No such operation: ${unknown.join(', ')}.`);
  if (other) warnings.push(`${other} HEAD, OPTIONS or TRACE operation(s) are not written.`);

  const included = operations.filter((o) => o.included);
  const skipped = operations.filter((o) => o.selected && o.skip && (!o.write || opts.includeWrites));
  const heldBack = operations.filter((o) => o.selected && o.write && !opts.includeWrites).length;
  const env = [...new Set(included.flatMap((o) => o.env))].sort();
  const source = oneLine(opts.source?.trim() || 'an API description');
  const suiteName = opts.suiteName?.trim() || title || basename(source).replace(/\.(json|ya?ml)$/i, '') || 'API';
  const baseURL = `${base.root}${base.path}`;
  const result = { suiteName, title, baseURL, tests: included.length, operations, env, warnings };

  if (env.length && !opts.baseURL?.trim() && base.root !== '${BASE_URL}') {
    warnings.push(`Credentials (${env.join(', ')}) will be sent to ${base.root}, the address written in the document. Check it before compiling.`);
  }
  if (included.some((o) => o.write)) {
    warnings.push(`${included.filter((o) => o.write).length} test(s) change data. "q-ace compile" sends them to the real application once, and every run sends them again: use a test environment.`);
  }
  if (included.length === 0) return { ...result, yaml: '' };

  const width = Math.max(3, String(included.length).length);
  const yamlDoc = new Document({
    suite: suiteName,
    baseURL: base.root,
    tags: ['from-openapi', ...clean(opts.tags).filter((x) => x !== 'from-openapi')],
    tests: included.map((o, i) => {
      const { request: r, checks: c } = drafts.get(o)!;
      const label = o.summary ?? o.operationId;
      return {
        id: `API-${String(i + 1).padStart(width, '0')}`,
        title: `${o.method} ${o.path}${label ? ` - ${short(oneLine(label))}` : ''}`,
        tags: [...new Set([o.write ? 'write' : 'read', ...o.tags.map(suiteTag).filter(Boolean), ...(o.deprecated ? ['deprecated'] : [])])],
        steps: [
          {
            api: {
              method: o.method,
              url: r.url,
              ...(Object.keys(r.headers).length ? { headers: r.headers } : {}),
              ...(r.json !== undefined ? { json: r.json } : {}),
              expect: c,
            },
          },
        ],
      };
    }),
  });
  yamlDoc.commentBefore = [
    ` Drafted by "q-ace from-openapi" from ${source}. No LLM was used. Review it before "q-ace compile",`,
    ' which sends every request below to the application once.',
    ...(included.some((o) => o.write) ? [' WARNING: tests tagged "write" change data. Use a test environment.'] : []),
    ` Requests go to ${oneLine(baseURL)}`,
    ...(env.length ? [` Set these environment variables (for example in .env): ${env.join(', ')}${env.includes('API_BASIC_AUTH') ? ' (API_BASIC_AUTH is "user:password" in base64)' : ''}`] : []),
    ...(heldBack ? [` ${heldBack} operation(s) that change data were left out (--include-writes writes them).`] : []),
    ...(skipped.length ? [' Not written, because the document does not give what is needed:', ...skipped.map((o) => `   ${oneLine(o.key)}: ${o.skip}`)] : []),
  ].join('\n');
  included.forEach((o, i) => {
    const node = yamlDoc.getIn(['tests', i], true);
    if (node instanceof YAMLMap && o.notes.length) node.commentBefore = o.notes.map((n) => ` ${oneLine(n)}`).join('\n');
  });
  const yaml = yamlDoc.toString({ lineWidth: 0 });
  try {
    parseSuite(yaml, 'from-openapi.yaml');
  } catch (e) {
    throw new Error(`The draft does not pass validation: ${e instanceof SuiteError ? e.issues.map((i) => i.message).join('; ') : (e as Error).message}`);
  }
  return { ...result, yaml };
}

export interface OpenApiSource {
  text: string;
  /** File name or address, without credentials or query. */
  source: string;
  documentURL?: string;
}

/** Reads the document from a file, or downloads it from an http(s) address (a plain GET, no credentials). */
export async function readOpenApiSource(fileOrURL: string): Promise<OpenApiSource> {
  const tooLong = () => new Error(`The document is too large (the limit is ${MAX_OPENAPI_CHARS} characters).`);
  if (!/^https?:\/\//i.test(fileOrURL)) {
    if (statSync(fileOrURL).size > MAX_OPENAPI_CHARS * 4) throw tooLong();
    return { text: readFileSync(fileOrURL, 'utf8'), source: basename(fileOrURL) };
  }
  let res: Response;
  let url: URL;
  try {
    url = new URL(fileOrURL);
    if (url.username || url.password) throw new Error('an address with a user name or password is not accepted');
    res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json, application/yaml, text/yaml, */*' } });
  } catch (e) {
    const cause = (e as { cause?: { message?: string } }).cause?.message;
    throw new Error(`The document could not be downloaded: ${cause || (e as Error).message}`);
  }
  if (!res.ok) throw new Error(`The document could not be downloaded: the server answered ${res.status}.${res.status === 401 || res.status === 403 ? ' Download it in your browser and use the file.' : ''}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_OPENAPI_CHARS * 4) throw tooLong();
    chunks.push(chunk);
  }
  const final = new URL(res.url || url);
  return { text: Buffer.concat(chunks).toString('utf8'), source: `${final.origin}${final.pathname}`, documentURL: `${final.origin}${final.pathname}` };
}
