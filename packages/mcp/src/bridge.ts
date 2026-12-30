import { approxTokens, type LLMProvider, type LLMRequest, type LLMResponse } from '@q-ace-dev/core';
import type { HealFinding, TestOutcome } from '@q-ace-dev/core/compile';

export type BridgeEvent =
  | { kind: 'request'; request: LLMRequest }
  | { kind: 'done'; outcome: TestOutcome }
  | { kind: 'healed'; finding: HealFinding };

/**
 * An `LLMProvider` whose "model" is the user's own coding agent. The compiler asks a question (`complete`); instead of
 * calling an API, the question is handed to whoever is waiting in `next()` (the MCP tool call that is answering the
 * agent), and the compiler stays paused until the agent calls back with a reply. This lets the whole existing compile
 * pipeline (deterministic parser, verification in a real browser, retries with feedback) run unchanged in MCP mode.
 */
export class AgentBridge implements LLMProvider {
  readonly id = 'agent';
  private current: { request: LLMRequest; resolve: (text: string) => void; reject: (e: Error) => void } | undefined;
  private queue: BridgeEvent[] = [];
  private waiter: ((e: BridgeEvent) => void) | undefined;

  /** The question the agent has to answer now, if any. */
  get pending(): LLMRequest | undefined {
    return this.current?.request;
  }

  complete(request: LLMRequest): Promise<LLMResponse> {
    return new Promise<LLMResponse>((resolve, reject) => {
      this.current = {
        request,
        reject,
        resolve: (text) =>
          resolve({
            text,
            model: 'agent',
            // MCP mode cannot know real token counts, so these are labelled estimates.
            usage: { inputTokens: approxTokens(request.system + request.user), outputTokens: approxTokens(text), cachedTokens: 0, estimated: true },
          }),
      };
      this.push({ kind: 'request', request });
    });
  }

  /** Gives the agent's reply to the paused compiler. Returns false when no question is open. */
  answer(text: string): boolean {
    const cur = this.current;
    if (!cur) return false;
    this.current = undefined;
    cur.resolve(text);
    return true;
  }

  /** Called by the job runner when the compile of the test has ended. */
  finish(outcome: TestOutcome): void {
    this.push({ kind: 'done', outcome });
  }

  /** Called by the job runner when healing of a failed test has ended. */
  finishHeal(finding: HealFinding): void {
    this.push({ kind: 'healed', finding });
  }

  /** Waits for the next question or for the end of the test. */
  next(): Promise<BridgeEvent> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => (this.waiter = resolve));
  }

  /** Stops a paused compile (the agent went away or another test was started). */
  cancel(reason = 'cancelled'): void {
    const cur = this.current;
    this.current = undefined;
    cur?.reject(new Error(reason));
  }

  private push(e: BridgeEvent): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w(e);
    } else {
      this.queue.push(e);
    }
  }
}
