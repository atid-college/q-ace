import type { Page } from '@playwright/test';
import { z } from 'zod';
import { extractJson, LLMError } from '../llm/providers.js';
import type { LLMProvider } from '../llm/types.js';
import { redactSecrets, takeSnapshot, type Snapshot, type SnapshotEntry } from './snapshot.js';
import { techniquePrompt, techniqueTag, type Technique } from './techniques.js';

/**
 * Flow exploration (opt-in): the LLM really uses the app, one action at a time, and each test is written from what happened.
 * A step is recorded only after it was performed, and an expected text only after it was seen on the page. Every flow starts in a
 * fresh browser session. This CHANGES the data of the app (it adds to carts, submits forms), so it is meant for test environments.
 */
export interface ExploreOptions {
  /** Most flows to write (default 5, 1 to 100). */
  maxFlows?: number;
  /** Most actions in one flow (default 10, 2 to 20). */
  maxSteps?: number;
  /** Test design techniques the flows should apply. */
  techniques?: Technique[] | undefined;
  /** The user's own instructions about what to test. */
  instructions?: string | undefined;
  /** Aborting stops after the current action; the flows verified so far are kept. */
  signal?: AbortSignal | undefined;
}

export interface ExploredFlow {
  title: string;
  /** Path of the page the flow starts on. */
  start: string;
  /** Tag of the testing technique, when techniques were asked for. */
  technique?: string;
  steps: Array<string | { step: string; expect: string | string[] }>;
}

/** A fresh session (logged in when the crawl logs in), already on the page at `path`. */
export type OpenSession = (path: string) => Promise<{ page: Page; close: () => Promise<void> }>;

export const DEFAULT_FLOWS = 5;
export const MAX_FLOWS = 100;
/** About how many LLM calls one flow takes (one per action); used to tell the user before a long run. */
export const CALLS_PER_FLOW = 8;
/** Older flows are listed by title only, so the prompt does not grow without end. */
const DETAILED_HISTORY = 25;
export const DEFAULT_FLOW_STEPS = 10;
export const MAX_FLOW_STEPS = 20;
/** Failed or refused actions in a row before a flow is closed. */
const MAX_ERRORS = 3;

/** Waits after a rate limit (free tiers count per minute; the provider's own short retries are not enough for them). */
const RATE_LIMIT_WAITS = [20_000, 40_000, 60_000];

/** Never performed, whatever the model asks: they end the session or destroy an account. */
const FORBIDDEN = /(log ?-?out|sign ?-?out|delete|destroy|deactivate|unsubscribe|close (my )?account|cancel (my )?(account|subscription)|התנתק|יציאה|מחק|מחיקה)/i;

const ref = z.string().regex(/^(f\d+)?e\d+$/);
const Reply = z.object({
  title: z.string().optional(),
  technique: z.string().optional(),
  expect: z.array(z.string()).optional(),
  action: z
    .discriminatedUnion('type', [
      z.object({ type: z.literal('click'), ref }),
      z.object({ type: z.literal('check'), ref }),
      z.object({ type: z.literal('fill'), ref, value: z.string() }),
      z.object({ type: z.literal('select'), ref, value: z.string() }),
    ])
    .optional(),
  done: z.boolean().optional(),
  stop: z.boolean().optional(),
});
type Action = NonNullable<z.infer<typeof Reply>['action']>;

const SYSTEM = `You are a QA engineer exploring a web application in a test environment, to write end-to-end tests of its real user flows. You work one action at a time: you see the accessibility snapshot of the current page, choose ONE action, and then see what really happened.
Each flow tests one thing a user wants to achieve (for example: add an item to the cart, apply a discount code, complete a purchase, see a validation error for bad input). Prefer the important business flows first, then error cases (a required field left empty, invalid input): after the main success path, a flow must test a DIFFERENT outcome, not the same one with other data. Never repeat a flow that was already written. Finish the flow: submit what you filled in before saying done.
Reply with JSON only:
{"title":"short name of this flow","expect":["text that is now visible and proves the PREVIOUS action worked"],"action":{"type":"click","ref":"e12"}}
Action types: {"type":"click","ref":..}, {"type":"check","ref":..}, {"type":"fill","ref":..,"value":".."}, {"type":"select","ref":..,"value":"option label"}.
When the flow has reached its goal, reply {"title":"...","expect":["..."],"done":true} with no action.
Each flow starts on the page you are told; test what can be done from there. When there is no further worthwhile flow to test starting from that page, reply {"stop":true}.
Rules:
- Use only refs that appear in the current snapshot.
- "expect" holds short texts copied exactly from the current snapshot (a message, a heading, a total). Never use values that change between runs (order numbers, dates, times). Leave it empty on the first turn.
- Invent realistic test data for forms. Use only obviously fake data, such as the card number 4242424242424242. Never type into password fields.
- Never log out, delete an account or unsubscribe.
- If an action failed, choose a different one.`;

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Usable inside the quotes of a plain-English step. */
const quotable = (s: string) => s.length > 0 && s.length <= 80 && !s.includes('"');

/** The name a person would use for the element: its accessible name, or the label or placeholder of a field. */
async function nameOf(page: Page, entry: SnapshotEntry): Promise<string> {
  if (entry.name && clean(entry.name)) return clean(entry.name);
  return clean(
    await page
      .locator(`aria-ref=${entry.ref}`)
      .evaluate((el) => {
        const e = el as HTMLInputElement;
        return (e.labels && e.labels[0]?.textContent) || e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.textContent || '';
      }, undefined, { timeout: 2000 })
      .catch(() => ''),
  );
}

/** Performs the action and returns the step in plain English; throws a message the model can act on. */
async function perform(page: Page, action: Action, snapshot: Snapshot): Promise<string> {
  const entry = snapshot.entries.get(action.ref);
  if (!entry) throw new Error(`there is no element ${action.ref} on this page`);
  const name = await nameOf(page, entry);
  if (!quotable(name)) throw new Error(`element ${action.ref} has no usable name; choose an element with a visible name`);
  if (FORBIDDEN.test(name)) throw new Error(`"${name}" is not allowed (it logs out or destroys data)`);
  const loc = page.locator(`aria-ref=${action.ref}`);
  if ((await loc.getAttribute('type', { timeout: 2000 }).catch(() => null)) === 'password') throw new Error('typing into password fields is not allowed');
  switch (action.type) {
    case 'click':
      await loc.click({ timeout: 5000 });
      return `Click "${name}"`;
    case 'check':
      await loc.check({ timeout: 5000 });
      return `Check "${name}"`;
    case 'fill':
      if (!quotable(action.value) || action.value.includes('${')) throw new Error('the value must be short plain text without quotes');
      await loc.fill(action.value, { timeout: 5000 });
      return `Enter "${action.value}" in the "${name}" field`;
    case 'select':
      if (!quotable(action.value)) throw new Error('the value must be the visible label of an option');
      await loc.selectOption({ label: action.value }, { timeout: 5000 });
      return `Select "${action.value}" in the "${name}" field`;
  }
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('load', { timeout: 5000 }).catch(() => undefined);
  await page.waitForLoadState('networkidle', { timeout: 2000 }).catch(() => undefined);
}

/** Only the texts that really are on the page now are kept: an expected result is never invented. */
async function seen(page: Page, texts: string[], secrets: Record<string, string>): Promise<string[]> {
  const out: string[] = [];
  for (const raw of texts.slice(0, 3)) {
    const text = clean(raw);
    if (!quotable(text) || text.includes('${') || Object.values(secrets).some((v) => v.length >= 3 && text.includes(v))) continue;
    if (await page.getByText(text).filter({ visible: true }).first().isVisible().catch(() => false)) out.push(text);
  }
  return out;
}

async function ask(provider: LLMProvider, system: string, user: string, log: (m: string) => void, signal: AbortSignal | undefined): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await provider.complete({ system, user, jsonMode: true, cacheSystem: true, maxTokens: 800 })).text;
    } catch (e) {
      const wait = RATE_LIMIT_WAITS[attempt];
      if (!(e instanceof LLMError && e.status === 429) || wait === undefined) throw e;
      log(`  the LLM rate limit was reached; waiting ${wait / 1000}s`);
      await new Promise<void>((r) => {
        const timer = setTimeout(r, wait);
        signal?.addEventListener('abort', () => { clearTimeout(timer); r(); }, { once: true });
      });
      if (signal?.aborted) throw e;
    }
  }
}

const clamp = (v: number | undefined, fallback: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v), min), max) : fallback);

export async function exploreFlows(open: OpenSession, startPaths: string[], provider: LLMProvider, secrets: Record<string, string>, opts: ExploreOptions, warnings: string[], log: (m: string) => void): Promise<ExploredFlow[]> {
  const maxFlows = clamp(opts.maxFlows, DEFAULT_FLOWS, 1, MAX_FLOWS);
  const maxSteps = clamp(opts.maxSteps, DEFAULT_FLOW_STEPS, 2, MAX_FLOW_STEPS);
  const system = SYSTEM + techniquePrompt(opts.techniques, opts.instructions && redactSecrets(opts.instructions, secrets));
  const flows: ExploredFlow[] = [];
  /** Titles and steps of what was already tried, so the model does something else each time. */
  const done: string[] = [];
  const history = () => done.map((d, i) => `- ${i < done.length - DETAILED_HISTORY ? d.split(': ')[0] : d}`).join('\n');
  /** The pages flows start from, in turns, so every area of a large app gets its share. A page the model is done with leaves. */
  const points = [...startPaths];
  let turnOf = 0;
  for (let n = 0; n < maxFlows && points.length > 0 && !opts.signal?.aborted; ) {
    const start = points[turnOf % points.length]!;
    let session: Awaited<ReturnType<OpenSession>>;
    try {
      session = await open(start);
    } catch (e) {
      warnings.push(`Exploration: could not open ${start} (${(e as Error).message.split('\n')[0]}).`);
      points.splice(turnOf % points.length, 1);
      continue;
    }
    let stop = false;
    let exhausted = false;
    // Outside the try: what was verified before an error (a rate limit, a closed page) is still a test.
    const steps: Array<{ step: string; expect: string[] }> = [];
    let title = '';
    let technique: string | undefined;
    try {
      const { page } = session;
      const origin = new URL(page.url()).origin;
      let error = '';
      let errors = 0;
      log(`Exploring flow ${n + 1} of ${maxFlows}, from ${start}`);
      // One extra turn after the last action, to say what it led to.
      for (let turn = 0; turn <= maxSteps + MAX_ERRORS && !opts.signal?.aborted; turn++) {
        const snapshot = await takeSnapshot(page);
        const last = steps.length >= maxSteps;
        const user = [
          `Flows already written:\n${done.length ? history() : '(none)'}`,
          `This flow starts on page ${start}.`,
          `Steps of the current flow so far:\n${steps.length ? steps.map((s, i) => `${i + 1}. ${s.step}`).join('\n') : '(none; you are starting a new flow)'}`,
          error ? `Your last action failed: ${error}` : '',
          last ? 'No actions are left in this flow: reply with "done": true and what is visible now.' : `Actions left in this flow: ${maxSteps - steps.length}`,
          `Current page: ${new URL(page.url()).pathname}\n${redactSecrets(snapshot.text, secrets)}`,
        ].filter(Boolean).join('\n\n');
        const text = await ask(provider, system, user, log, opts.signal);
        let reply: z.infer<typeof Reply>;
        try {
          reply = Reply.parse(extractJson(text));
        } catch {
          error = 'your reply was not JSON in the requested format';
          if (++errors >= MAX_ERRORS) break;
          continue;
        }
        if (reply.stop) {
          exhausted = steps.length === 0;
          break;
        }
        if (reply.title?.trim()) title = clean(reply.title);
        technique = techniqueTag(reply.technique, opts.techniques, opts.instructions) ?? technique;
        const previous = steps.at(-1);
        // Only a click has a result worth checking; what a filled field "shows" is noise that breaks later.
        if (previous?.step.startsWith('Click ') && !error && reply.expect) previous.expect = await seen(page, reply.expect, secrets);
        if (reply.done || !reply.action || last) break;
        try {
          const step = await perform(page, reply.action, snapshot);
          await settle(page);
          if (new URL(page.url()).origin !== origin) {
            warnings.push(`Exploration: "${step}" leaves the site; the flow ends before it.`);
            break;
          }
          steps.push({ step, expect: [] });
          log(`  ${step}`);
          error = '';
          errors = 0;
        } catch (e) {
          error = (e as Error).message.split('\n')[0]!;
          if (++errors >= MAX_ERRORS) break;
        }
      }
    } catch (e) {
      if (!opts.signal?.aborted) {
        const message = e instanceof LLMError && e.status === 429 ? 'the LLM rate limit was reached (wait a few minutes, or ask for fewer flows)' : (e as Error).message.split('\n')[0];
        warnings.push(`Exploration stopped after ${flows.length} complete flow(s): ${message}`);
      }
      stop = true;
    } finally {
      await session.close();
    }
    if (exhausted) {
      points.splice(turnOf % points.length, 1);
      continue;
    }
    n++;
    turnOf++;
    // A flow ends at its last verified result; one that never checks anything is not a test.
    const verified = steps.slice(0, steps.reduce((end, s, i) => (s.expect.length ? i + 1 : end), 0));
    // A flow that is only the beginning of an earlier one adds nothing.
    const path = verified.map((s) => s.step).join('; ');
    if (verified.length > 0 && flows.some((f) => f.start === start && `${f.steps.map((s) => (typeof s === 'string' ? s : s.step)).join('; ')}; `.startsWith(`${path}; `))) {
      done.push(`${title || 'unfinished flow'}: ${steps.map((s) => s.step).join('; ')}`);
    } else if (verified.length > 0) {
      const name = title || `Flow ${flows.length + 1}`;
      flows.push({
        title: name,
        start,
        ...(technique ? { technique } : {}),
        steps: verified.map((s) => (s.expect.length ? { step: s.step, expect: s.expect.map((t) => `The text "${t}" is displayed`) } : s.step)),
      });
      done.push(`${name}: ${verified.map((s) => s.step).join('; ')}`);
    } else if (steps.length > 0) {
      warnings.push(`Exploration: a flow was dropped because nothing in it could be verified (${steps.map((s) => s.step).join('; ')}).`);
      done.push(`${title || 'unverified flow'}: ${steps.map((s) => s.step).join('; ')}`);
    }
    if (stop) break;
  }
  return flows;
}
