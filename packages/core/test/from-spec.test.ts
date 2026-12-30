import { describe, expect, it } from 'vitest';
import { fromSpec, retargetSpecSuite, splitSpec } from '../src/compile/index.js';
import type { LLMProvider, LLMRequest } from '../src/llm/types.js';
import { parseSuite } from '../src/load.js';

const SPEC = `# Shop

The shop sells books.

## REQ-1 Sign in
A user signs in with an email and a password.

### Acceptance criteria
- A wrong password shows "Bad credentials".

## Cart
Rules of the cart.

- FR-2.1: A book can be added to the cart.
- **FR-2.2** The cart shows the total.

\`\`\`
## not a heading
REQ-99 not a requirement
\`\`\`

## Search
The user searches by title.
`;

const fake = (reply: (req: LLMRequest, call: number) => unknown) => {
  const requests: LLMRequest[] = [];
  const provider: LLMProvider = {
    id: 'fake:spec',
    async complete(req) {
      requests.push(req);
      return { text: JSON.stringify(reply(req, requests.length)), model: 'fake:spec', usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, estimated: false } };
    },
  };
  return { provider, requests };
};
const test = (title: string) => ({ title, priority: 'high', steps: [{ step: 'Navigate to /' }, { step: 'Click "Go"', expect: ['The text "Done" is displayed'] }] });

describe('splitSpec', () => {
  it('splits by headings and requirement ids, and keeps subsections with their requirement', () => {
    const doc = splitSpec(SPEC);
    expect(doc.title).toBe('Shop');
    expect(doc.requirements.map((r) => r.id)).toEqual(['REQ-1', 'FR-2.1', 'FR-2.2', 'REQ-001']);
    const [signIn, add, total, search] = doc.requirements;
    expect(signIn).toMatchObject({ title: 'Sign in', line: 5 });
    expect(signIn!.text).toContain('Bad credentials');
    expect(add!.context).toContain('Rules of the cart.');
    expect(add!.context).toContain('The shop sells books.');
    expect(total!.text).toContain('REQ-99'); // inside a code block: part of the requirement, not a new one
    expect(search).toMatchObject({ title: 'Search', path: [] });
  });

  it('handles plain text, repeated ids and bad input', () => {
    const plain = splitSpec('Login\n\nThe user signs in.\n\nLogout\n\nThe user signs out.\r\n');
    expect(plain.title).toBe('Login');
    expect(splitSpec('Intro line.\n\nSecond requirement.').requirements.map((r) => r.id)).toEqual(['REQ-001', 'REQ-002']);
    const twice = splitSpec('US-1 short\nUS-2 other\nUS-1 details');
    expect(twice.requirements.map((r) => r.id)).toEqual(['US-1', 'US-2']);
    expect(twice.requirements[0]!.text).toContain('details');
    expect(twice.warnings).toHaveLength(1);
    expect(() => splitSpec('  \n ')).toThrow(/empty/);
    expect(() => splitSpec('a\u0000b')).toThrow(/UTF-8/);
  });
});

describe('fromSpec', () => {
  it('gives every call the whole document, unless it is too long', async () => {
    const { provider, requests } = fake(() => ({ tests: [test('Works')] }));
    const text = ['# Shop', '## REQ-1 Cart', 'The cart.', '## REQ-2 Coupon', 'The code is "WELCOME10".'].join('\n');
    await fromSpec({ text, provider, only: ['REQ-1'] });
    expect(requests[0]!.system).toContain('WELCOME10');
    expect(requests[0]!.user).not.toContain('WELCOME10');
    const long = await fromSpec({ text: text + 'x'.repeat(40_000), provider, only: ['REQ-1'] });
    expect(requests[1]!.system).not.toContain('WELCOME10');
    expect(long.warnings.join()).toContain('document is long');
  });

  it('makes one call per requirement and drafts a traceable suite', async () => {
    process.env.SPEC_TEST_PASSWORD = 'hunter2-spec';
    const { provider, requests } = fake((req) =>
      req.user.includes('Requirement REQ-001') ? { tests: [], unclear: ['Which results are shown?'] } : { tests: [test('Works')], unclear: req.user.includes('Requirement REQ-1:') ? ['What happens after 3 tries?'] : [] },
    );
    const progress: number[] = [];
    const r = await fromSpec({ text: SPEC.replace('and a password.', 'and a password (hunter2-spec).'), source: 'shop.md', provider, onProgress: (done) => progress.push(done) });
    expect(requests).toHaveLength(4);
    expect(requests.map((x) => x.system + x.user).join('\n')).not.toContain('hunter2-spec');
    expect(requests[0]!.system).toContain('at most 12');
    expect(progress).toEqual([0, 1, 2, 3, 4]);
    expect(r.tests).toBe(3);
    expect(r.suiteName).toBe('Shop');
    expect(r.requirements.map((x) => [x.id, x.tests])).toEqual([['REQ-1', ['SPEC-001']], ['FR-2.1', ['SPEC-002']], ['FR-2.2', ['SPEC-003']], ['REQ-001', []]]);
    const suite = parseSuite(r.yaml, 'shop.yaml');
    expect(suite.tags).toEqual(['from-spec']);
    expect(suite.tests[1]!.tags).toEqual(['FR-2.1', 'ai']);
    expect(r.yaml).toContain('# Requirement REQ-1: Sign in (line 5)');
    expect(r.yaml).toContain('# Unclear in the specification: What happens after 3 tries?');
    expect(r.yaml).toContain('REQ-001 Search (line 22): no tests (unclear: Which results are shown?)');

    const moved = retargetSpecSuite(r.yaml, { suiteName: 'Renamed', baseURL: 'https://x.test', tags: ['smoke'] });
    expect(parseSuite(moved, 'm.yaml')).toMatchObject({ suite: 'Renamed', baseURL: 'https://x.test', tags: ['from-spec', 'smoke'] });
    expect(moved).toContain('# Requirement REQ-1');
  });

  it('enforces the limit, adds the opening navigation and respects the chosen requirements', async () => {
    const { provider, requests } = fake(() => ({ tests: Array.from({ length: 20 }, (_, i) => ({ title: `T${i}`, steps: ['Click "Go"'] })) }));
    const r = await fromSpec({ text: SPEC, provider, only: ['fr-2.2'], testsPerRequirement: 2 });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.system).toContain('at most 2 test(s)');
    expect(r.tests).toBe(2);
    expect(parseSuite(r.yaml, 'x.yaml').tests[0]!.steps).toEqual(['Navigate to /', 'Click "Go"']);
    expect(r.requirements.find((x) => x.id === 'REQ-1')!.generated).toBe(false);
    expect(r.warnings.join('\n')).toMatch(/SPEC-001 \(FR-2\.2\): no expected result/);
    await expect(fromSpec({ text: SPEC, provider, only: ['NOPE-1'] })).rejects.toThrow(/No such requirement/);
  });

  it('turns a check written as a step into an expected result of the step before', async () => {
    const { provider, requests } = fake(() => ({
      tests: [{ title: 'Totals', steps: ['Navigate to /', 'Click "Add"', 'Verify the cart shows "Total $23"', 'Check that "Delivery $5" is shown', 'The text "Tea" is not displayed', 'Check "Remember me"'] }],
    }));
    const r = await fromSpec({ text: SPEC, provider, only: ['FR-2.2'] });
    expect(requests[0]!.system).toContain('fresh browser');
    expect(parseSuite(r.yaml, 'x.yaml').tests[0]!.steps).toEqual([
      'Navigate to /',
      { step: 'Click "Add"', expect: ['the cart shows "Total $23"', '"Delivery $5" is shown', 'The text "Tea" is not displayed'] },
      'Check "Remember me"',
    ]);
  });

  it('stops on cancel and after repeated failures', async () => {
    const controller = new AbortController();
    const cancelling = fake(() => {
      controller.abort();
      return { tests: [test('x')] };
    });
    await expect(fromSpec({ text: SPEC, provider: cancelling.provider, signal: controller.signal })).rejects.toThrow('cancelled');
    expect(cancelling.requests).toHaveLength(1);
    let calls = 0;
    const broken: LLMProvider = { id: 'broken', complete: async () => { calls++; throw new Error('401 bad key'); } };
    await expect(fromSpec({ text: SPEC, provider: broken })).rejects.toThrow(/401 bad key/);
    expect(calls).toBe(3);
  });
});
