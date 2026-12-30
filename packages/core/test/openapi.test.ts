import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseSuite } from '../src/load.js';
import { fromOpenApi, type FromOpenApiOptions } from '../src/openapi.js';

const DOC = {
  openapi: '3.0.3',
  info: { title: 'Pet shop' },
  servers: [{ url: 'https://api.example.com/v2' }],
  security: [{ bearer: [] }],
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    parameters: { petId: { name: 'petId', in: 'path', required: true, schema: { type: 'integer', example: 7 } } },
    schemas: {
      Pet: { type: 'object', required: ['id', 'name', 'secretNote'], properties: { id: { type: 'integer' }, name: { type: 'string' }, secretNote: { type: 'string', writeOnly: true } } },
      Dog: { allOf: [{ $ref: '#/components/schemas/Pet' }, { type: 'object', required: ['breed', 'a.b'] }] },
      Loop: { $ref: '#/components/schemas/Loop' },
    },
  },
  paths: {
    '/pets': {
      get: {
        operationId: 'listPets',
        tags: ['pets'],
        summary: 'List pets',
        parameters: [
          { name: 'status', in: 'query', required: true, schema: { type: 'string', enum: ['free', 'sold'] } },
          { name: 'ids', in: 'query', required: true, schema: { type: 'array', items: { type: 'integer', default: 1 } } },
          { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
        ],
        responses: { 200: { content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Pet' } } } } } },
      },
      post: {
        operationId: 'createPet',
        tags: ['pets'],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['name', 'password'], properties: { name: { type: 'string', example: 'Rex' }, password: { type: 'string', example: 'hunter2' } } } } } },
        responses: { 201: { description: 'created' }, 400: { description: 'bad' } },
      },
    },
    '/pets/{petId}': {
      parameters: [{ $ref: '#/components/parameters/petId' }],
      get: { tags: ['pets'], security: [], responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Dog' } } } } } },
      delete: { responses: { 204: { description: 'gone' } } },
    },
    '/orders/{orderId}': { get: { tags: ['orders'], parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: {} } } },
    '/remote': { get: { parameters: [{ $ref: 'https://evil.example/p.json#/x' }], responses: { 200: {} } } },
    '/loose': { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: 'other.yaml#/Pet' } } } } } } },
  },
};

const make = (extra: Partial<FromOpenApiOptions> = {}, doc: unknown = DOC) => fromOpenApi({ text: JSON.stringify(doc), source: 'shop.json', ...extra });
const steps = (yaml: string) => parseSuite(yaml, 'x.yaml').tests.map((t) => (t.steps[0] as { api: Record<string, any> }).api);

describe('fromOpenApi', () => {
  it('writes GET operations only, filled from the document, with the checks it states', () => {
    const r = make();
    const suite = parseSuite(r.yaml, 'x.yaml');
    expect(suite.baseURL).toBe('https://api.example.com');
    expect(suite.tags).toEqual(['from-openapi']);
    expect(suite.tests.map((t) => t.title)).toEqual(['GET /pets - List pets', 'GET /pets/{petId}', 'GET /loose']);
    expect(suite.tests[0]!.tags).toEqual(['read', 'pets']);
    const [list, one, loose] = steps(r.yaml);
    expect(list).toMatchObject({ method: 'GET', url: '/v2/pets?status=free&ids=1', headers: { Authorization: 'Bearer ${API_TOKEN}' }, expect: { status: 200, headers: { 'content-type': 'application/json' } } });
    expect(list!.expect.json).toBeUndefined(); // an array: no top-level fields
    expect(one).toMatchObject({ url: '/v2/pets/7', expect: { json: { id: { exists: true }, name: { exists: true }, breed: { exists: true } } } });
    expect(one!.headers).toBeUndefined(); // security: [] on the operation
    expect(Object.keys(one!.expect.json)).toEqual(['id', 'name', 'breed']); // write-only and dotted names left out
    expect(loose!.expect.json).toBeUndefined(); // a remote $ref only removes the field check
    expect(r.env).toEqual(['API_TOKEN']);
    expect(r.yaml).toContain('first allowed value');
    expect(r.yaml).toContain('2 operation(s) that change data were left out');
    expect(r.warnings.join('\n')).toContain('sent to https://api.example.com');
  });

  it('reports what cannot be filled and never guesses', () => {
    const r = make();
    const skip = (key: string) => r.operations.find((o) => o.key === key)!.skip;
    expect(skip('GET /orders/{orderId}')).toContain('has no example or default');
    expect(skip('GET /remote')).toContain('not fetched');
    expect(r.yaml).toContain('GET /orders/{orderId}: the required path parameter "orderId"');
  });

  it('writes data-changing operations only when asked, with placeholders for secrets', () => {
    const r = make({ includeWrites: true, paths: ['/pets'] });
    const written = steps(r.yaml);
    expect(written.map((s) => s.method)).toEqual(['GET', 'POST', 'GET', 'DELETE']);
    expect(written[1]).toMatchObject({ url: '/v2/pets', json: { name: 'Rex', password: '${API_PASSWORD}' }, expect: { status: 201 } });
    expect(r.yaml).not.toContain('hunter2');
    expect(r.yaml).toContain('WARNING');
    expect(r.env).toEqual(['API_PASSWORD', 'API_TOKEN']);
    expect(r.warnings.join('\n')).toContain('change data');
    // Asking for a write operation by name is not an opt-in.
    expect(make({ only: ['createPet'] }).tests).toBe(0);
  });

  it('selects by tag, path and operation', () => {
    expect(make({ apiTags: ['ORDERS'] }).tests).toBe(0);
    expect(make({ apiTags: ['pets'] }).tests).toBe(2);
    expect(make({ paths: ['/pets/*'] }).tests).toBe(1);
    expect(make({ only: ['listPets', 'GET /loose'] }).tests).toBe(2);
    expect(() => make({ only: ['nope'] })).toThrow('No such operation: nope');
  });

  it('takes the base URL from the document, the download address or the caller', () => {
    const url = (extra: Partial<FromOpenApiOptions>, servers: unknown) => {
      const r = make({ only: ['listPets'], ...extra }, { ...DOC, servers });
      return [parseSuite(r.yaml, 'x.yaml').baseURL, steps(r.yaml)[0]!.url.split('?')[0]];
    };
    expect(url({}, [{ url: '/api/v3' }])).toEqual(['${BASE_URL}', '/api/v3/pets']);
    expect(url({ documentURL: 'http://localhost:8080/docs/openapi.json' }, [{ url: '/api/v3/' }])).toEqual(['http://localhost:8080', '/api/v3/pets']);
    expect(url({ baseURL: 'http://localhost:1234' }, [{ url: 'https://prod.example.com/v2' }])).toEqual(['http://localhost:1234', '/v2/pets']);
    expect(url({ baseURL: 'http://localhost:1234/x/' }, [{ url: 'https://prod.example.com/v2' }])).toEqual(['http://localhost:1234', '/x/pets']);
    expect(url({ baseURL: '${API_HOST}' }, undefined)).toEqual(['${API_HOST}', '/pets']);
    expect(url({}, [{ url: 'https://{env}.example.com', variables: { env: { default: 'test' } } }])).toEqual(['https://test.example.com', '/pets']);
    expect(() => make({ baseURL: 'ftp://x' })).toThrow('base URL');
  });

  it('reads Swagger 2.0 YAML', () => {
    const r = fromOpenApi({
      text: `swagger: 2.0
info: { title: Old }
host: api.example.com
basePath: /v1
schemes: [http]
produces: [application/json]
securityDefinitions:
  key: { type: apiKey, name: api_key, in: query }
security:
  - key: []
definitions:
  User: { type: object, required: [id], properties: { id: { type: integer } } }
paths:
  /users/{id}:
    get:
      parameters:
        - { name: id, in: path, required: true, type: integer, x-example: 3 }
        - { name: X-Tenant, in: header, required: true, type: string, default: acme }
      responses:
        200: { description: ok, schema: { $ref: '#/definitions/User' } }
  /users:
    post:
      parameters:
        - { name: body, in: body, required: true, schema: { type: object, required: [name], properties: { name: { type: string } } } }
      responses:
        default: { description: x }
`,
      includeWrites: true,
    });
    expect(parseSuite(r.yaml, 'x.yaml').baseURL).toBe('http://api.example.com');
    expect(steps(r.yaml)[0]).toMatchObject({ url: '/v1/users/3?api_key=${API_KEY}', headers: { 'X-Tenant': 'acme' }, expect: { status: 200, headers: { 'content-type': 'application/json' }, json: { id: { exists: true } } } });
    expect(r.operations[1]!.skip).toContain('no example');
  });

  it('does not let a document read environment variables or leave the server', () => {
    const doc = {
      openapi: '3.1.0',
      components: { securitySchemes: { OPENAI: { type: 'apiKey', name: 'x-key', in: 'header' } } },
      paths: {
        '/a/{v}': { get: { parameters: [{ name: 'v', in: 'path', required: true, example: '${OPENAI_API_KEY}' }], responses: {} } },
        '/b': { get: { parameters: [{ name: 'h', in: 'header', required: true, example: '{{token}}' }], responses: {} } },
        '/c/${OPENAI_API_KEY}': { get: { responses: {} } },
        '//evil.example/d': { get: { responses: {} } },
        '/e': { get: { security: [{ OPENAI: [] }], responses: {} } },
      },
    };
    const r = make({}, doc);
    expect(r.tests).toBe(1);
    expect(r.env).toEqual(['API_KEY']);
    expect(parse(r.yaml).tests[0].steps[0].api.url).toBe('/e');
    expect(r.operations.filter((o) => o.skip)).toHaveLength(4);
    expect(parse(make({}, { ...doc, servers: [{ url: 'https://x.example/${OPENAI_API_KEY}' }] }).yaml).baseURL).toBe('${BASE_URL}');
  });

  it('refuses what is not an API description', () => {
    expect(() => fromOpenApi({ text: 'a: [' })).toThrow('neither valid JSON nor valid YAML');
    expect(() => fromOpenApi({ text: 'suite: x' })).toThrow('openapi: 3.x');
    expect(() => fromOpenApi({ text: 'openapi: 3.0.0\npaths: {}' })).toThrow('no paths');
  });
});
