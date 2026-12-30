import { extractJson } from './llm/providers.js';
import type { LLMProvider } from './llm/types.js';
import type { ResultRow, RunRow } from './history.js';

export type Lang = 'en' | 'he';
export type Category = 'product-bug' | 'test-bug' | 'environment' | 'flaky' | 'data' | 'unknown';
export type Grade = 'A' | 'B' | 'C' | 'D' | 'F';

const isFail = (r: Pick<ResultRow, 'status'>) => r.status === 'failed' || r.status === 'timedOut';

// ---------- Flaky detection ----------

export interface FlakyTest {
  testKey: string;
  testId: string;
  /** Results looked at (skipped ones are ignored). */
  runs: number;
  passed: number;
  failed: number;
  /** Runs where Playwright itself marked the test flaky (it passed on a retry). */
  retried: number;
  /** Pass/fail changes between consecutive runs of the same code. */
  flips: number;
  reasons: Array<'retry' | 'mixed'>;
  grade: Grade;
}

export interface FlakyOptions {
  /** How many of the newest runs are considered (default 20). */
  window?: number;
}

/** Share of runs that were clean (passed on the first try) mapped to A-F. */
export function stabilityGrade(clean: number, total: number): Grade {
  if (total === 0) return 'A';
  const r = clean / total;
  return r >= 0.98 ? 'A' : r >= 0.95 ? 'B' : r >= 0.9 ? 'C' : r >= 0.8 ? 'D' : 'F';
}

/**
 * A test is flaky when Playwright marked it flaky (passed after a retry) in the window, or when, on the SAME generated
 * code, it both passed and failed in the window. A change of the generated code starts a fresh comparison, so
 * a test that was fixed (or healed) is not blamed for what it did before. A test that always fails is not flaky.
 */
export function detectFlaky(rows: ResultRow[], opts: FlakyOptions = {}): FlakyTest[] {
  const window = opts.window ?? 20;
  const runIds = [...new Set(rows.map((r) => r.runId))].sort((a, b) => a - b).slice(-window);
  const inWindow = new Set(runIds);
  const byTest = new Map<string, ResultRow[]>();
  for (const r of rows) {
    if (!inWindow.has(r.runId) || r.status === 'skipped') continue;
    (byTest.get(r.testKey) ?? byTest.set(r.testKey, []).get(r.testKey)!).push(r);
  }
  const out: FlakyTest[] = [];
  for (const [testKey, list] of byTest) {
    list.sort((a, b) => a.runId - b.runId);
    const latest = list[list.length - 1]!;
    // Same code as the newest result; results without a hash are treated as the same code.
    const same = list.filter((r) => (r.codeHash ?? '') === (latest.codeHash ?? ''));
    const retried = same.filter((r) => r.status === 'flaky').length;
    const passed = same.filter((r) => r.status === 'passed' || r.status === 'flaky').length;
    const failed = same.filter(isFail).length;
    let flips = 0;
    for (let i = 1; i < same.length; i++) if (isFail(same[i]!) !== isFail(same[i - 1]!)) flips++;
    const reasons: FlakyTest['reasons'] = [];
    if (retried > 0) reasons.push('retry');
    if (passed > 0 && failed > 0) reasons.push('mixed');
    if (reasons.length === 0) continue;
    const clean = same.filter((r) => r.status === 'passed').length;
    out.push({ testKey, testId: latest.testId, runs: same.length, passed, failed, retried, flips, reasons, grade: stabilityGrade(clean, same.length) });
  }
  return out.sort((a, b) => b.flips + b.retried - (a.flips + a.retried) || a.testKey.localeCompare(b.testKey));
}

/** Stability grade of every test over the window (for the report). */
export function gradeTests(rows: ResultRow[], window = 20): Map<string, Grade> {
  const runIds = new Set([...new Set(rows.map((r) => r.runId))].sort((a, b) => a - b).slice(-window));
  const by = new Map<string, ResultRow[]>();
  for (const r of rows) if (runIds.has(r.runId) && r.status !== 'skipped') (by.get(r.testKey) ?? by.set(r.testKey, []).get(r.testKey)!).push(r);
  return new Map([...by].map(([k, l]) => [k, stabilityGrade(l.filter((r) => r.status === 'passed').length, l.length)]));
}

// ---------- Failure clusters ----------

export interface Cluster {
  fingerprint: string;
  kind: string;
  count: number;
  tests: string[];
  firstSeenRun: number;
  lastSeenRun: number;
  /** One failing result that stands for the whole cluster (this is all an LLM gets to see). */
  representative: { testKey: string; message: string };
  /** Verdict without an LLM, from the failure class and flakiness. */
  category: Category;
  /** Set by the LLM stage. */
  cause?: string;
  recommendation?: string;
}

/** First guess at the root cause from what Playwright says; an LLM (or the user's agent) can refine it. */
export function heuristicCategory(kind: string | undefined, flaky: boolean): Category {
  if (flaky) return 'flaky';
  switch (kind) {
    case 'locator':
    case 'not-compiled':
      return 'test-bug';
    case 'assertion':
    case 'app-error':
      return 'product-bug';
    case 'environment':
    case 'timeout':
      return 'environment';
    default:
      return 'unknown';
  }
}

/** Groups failing results by fingerprint, biggest cluster first. `flaky` marks tests whose failures are explained by flakiness. */
export function clusterFailures(failing: ResultRow[], flaky: Set<string> = new Set()): Cluster[] {
  const map = new Map<string, Cluster>();
  for (const r of failing) {
    if (!r.fingerprint || !r.errorMessage) continue;
    let c = map.get(r.fingerprint);
    if (!c) {
      c = {
        fingerprint: r.fingerprint,
        kind: r.errorKind ?? 'unknown',
        count: 0,
        tests: [],
        firstSeenRun: r.runId,
        lastSeenRun: r.runId,
        representative: { testKey: r.testKey, message: r.errorMessage },
        category: 'unknown',
      };
      map.set(r.fingerprint, c);
    }
    c.count++;
    if (!c.tests.includes(r.testKey)) c.tests.push(r.testKey);
    c.firstSeenRun = Math.min(c.firstSeenRun, r.runId);
    c.lastSeenRun = Math.max(c.lastSeenRun, r.runId);
  }
  for (const c of map.values()) c.category = heuristicCategory(c.kind, c.tests.every((t) => flaky.has(t)));
  return [...map.values()].sort((a, b) => b.count - a.count || a.fingerprint.localeCompare(b.fingerprint));
}

// ---------- The full analysis ----------

export interface Insights {
  generatedAt: string;
  lang: Lang;
  /** Runs the failures were taken from (newest first). */
  runs: RunRow[];
  /** Pass rate (0-1) of recent runs, oldest first, for the trend line. */
  trend: Array<{ runId: number; passRate: number }>;
  totals: { tests: number; failed: number; flaky: number };
  clusters: Cluster[];
  flaky: FlakyTest[];
  /** Tests failing now that passed in the previous run. */
  newFailures: string[];
  /** Tests that failed in the previous run and pass now. */
  fixed: string[];
  /** One entry per result row, so a test that ran in several browser projects shows up once per project. */
  slowest: Array<{ testKey: string; project?: string; durationMs: number }>;
  /** Tests of the latest run that passed only because a stored fallback locator was used (in-run healing). */
  healedInRun: Array<{ testKey: string; times: number }>;
  llm?: { model: string; inputTokens: number; outputTokens: number; estimated: boolean; /** The start of the model's reply, kept only when none of its verdicts could be matched to a cluster. */ unmatchedReply?: string };
}

export interface InsightOptions {
  /** How many of the newest runs' failures to cluster (default 1: the latest run). */
  runs?: number;
  /** Runs considered for flakiness and trends (default 20). */
  window?: number;
  lang?: Lang;
  now?: Date;
}

export function buildInsights(runs: RunRow[], rows: ResultRow[], opts: InsightOptions = {}): Insights {
  const take = Math.max(1, opts.runs ?? 1);
  const window = opts.window ?? 20;
  const newest = [...runs].sort((a, b) => b.id - a.id);
  const scope = newest.slice(0, take);
  const scopeIds = new Set(scope.map((r) => r.id));
  const flaky = detectFlaky(rows, { window });
  const flakySet = new Set(flaky.map((f) => f.testKey));
  const failing = rows.filter((r) => scopeIds.has(r.runId) && isFail(r));
  const latestId = newest[0]?.id;
  const prevId = newest[1]?.id;
  const state = (runId: number | undefined) => new Map(rows.filter((r) => r.runId === runId && r.status !== 'skipped').map((r) => [r.testKey, isFail(r)]));
  const now = state(latestId);
  const before = state(prevId);
  const latestRows = rows.filter((r) => r.runId === latestId);
  return {
    generatedAt: (opts.now ?? new Date()).toISOString(),
    lang: opts.lang ?? 'en',
    runs: scope,
    trend: newest
      .slice(0, window)
      .reverse()
      .map((r) => ({ runId: r.id, passRate: r.total - r.skipped > 0 ? (r.passed + r.flaky) / (r.total - r.skipped) : 1 })),
    totals: { tests: latestRows.filter((r) => r.status !== 'skipped').length, failed: failing.length, flaky: flaky.length },
    clusters: clusterFailures(failing, flakySet),
    flaky,
    newFailures: [...now].filter(([k, f]) => f && before.get(k) === false).map(([k]) => k).sort(),
    fixed: [...before].filter(([k, f]) => f && now.get(k) === false).map(([k]) => k).sort(),
    healedInRun: latestRows.filter((r) => (r.healed ?? 0) > 0).map((r) => ({ testKey: r.testKey, times: r.healed ?? 0 })),
    slowest: [...latestRows].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5).map((r) => ({ testKey: r.testKey, ...(r.project ? { project: r.project } : {}), durationMs: r.durationMs })),
  };
}

// ---------- Optional LLM stage ----------

export const ANALYZE_SYSTEM = `You are a senior QA engineer doing root cause analysis of failed Playwright tests.
You get one representative failure per cluster (clusters are groups of failures with the same error signature).
For each cluster decide the most likely category:
- product-bug: the application behaves wrongly (a failed expectation, a server error)
- test-bug: the test is wrong or out of date (a locator no longer matches, wrong expectation)
- environment: infrastructure, network, timing or load problems
- flaky: nondeterministic behaviour
- data: wrong or missing test data
- unknown: not enough evidence
Never guess beyond the evidence. Reply with JSON only:
{"clusters":[{"id":1,"fingerprint":"...","category":"...","cause":"one or two sentences","recommendation":"one concrete next step"}]}
Copy "id" and "fingerprint" of each cluster unchanged. Write "cause" and "recommendation" in the language requested by the user message.`;

const CATEGORIES: Category[] = ['product-bug', 'test-bug', 'environment', 'flaky', 'data', 'unknown'];

/** Replaces known secret values in free text by their names, so they never reach an LLM. */
export function redactText(text: string, secrets: Record<string, string>): string {
  let out = text;
  for (const [name, value] of Object.entries(secrets)) if (value.length >= 3) out = out.split(value).join(`\${${name}}`);
  return out;
}

export function analyzePrompt(clusters: Cluster[], lang: Lang, secrets: Record<string, string> = {}): string {
  const items = clusters.map((c, i) => ({
    id: i + 1,
    fingerprint: c.fingerprint,
    failureClass: c.kind,
    failures: c.count,
    tests: c.tests.slice(0, 5),
    guess: c.category,
    error: redactText(c.representative.message, secrets).slice(0, 1500),
  }));
  return `Language for "cause" and "recommendation": ${lang === 'he' ? 'Hebrew' : 'English'}.\nClusters:\n${JSON.stringify(items, null, 2)}`;
}

/** Sends one representative per cluster to the LLM and merges the verdicts in. The input is changed and returned. */
export async function enrichWithLlm(insights: Insights, provider: LLMProvider, secrets: Record<string, string> = {}): Promise<Insights> {
  if (insights.clusters.length === 0) return insights;
  const res = await provider.complete({ system: ANALYZE_SYSTEM, user: analyzePrompt(insights.clusters, insights.lang, secrets), jsonMode: true, cacheSystem: true, maxTokens: 2500 });
  type Verdict = { id?: number | string; fingerprint?: string; category?: string; cause?: string; recommendation?: string };
  const json = extractJson(res.text) as { clusters?: Verdict[] } | Verdict[];
  const verdicts: Verdict[] = Array.isArray(json) ? json : Array.isArray(json.clusters) ? json.clusters : [];
  let merged = 0;
  for (const v of verdicts) {
    // The short numeric id is echoed far more reliably than a long fingerprint (models often return it as a string); the fingerprint stays as a second key.
    const n = Number(v.id);
    const c = (Number.isInteger(n) ? insights.clusters[n - 1] : undefined) ?? insights.clusters.find((x) => x.fingerprint === v.fingerprint);
    if (!c) continue;
    merged++;
    if (v.category && (CATEGORIES as string[]).includes(v.category)) c.category = v.category as Category;
    if (v.cause) c.cause = v.cause;
    if (v.recommendation) c.recommendation = v.recommendation;
  }
  insights.llm = { model: res.model, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, estimated: res.usage.estimated, ...(merged === 0 ? { unmatchedReply: res.text.slice(0, 2000) } : {}) };
  return insights;
}

// ---------- Report ----------

const T = {
  en: {
    title: 'Q-Ace insights',
    summary: 'Summary',
    runInfo: (n: number, tests: number, failed: number, flaky: number) => `Looked at ${n} run(s): ${failed} failure(s) across them; ${tests} test(s) in the latest run; ${flaky} flaky test(s) in the history window.`,
    noHistory: 'No run history yet. Run the tests with "q-ace run" first.',
    allGreen: 'No failures in the analyzed run(s).',
    clusters: 'Failure clusters',
    cluster: (c: Cluster) => `${c.count} failure(s) in ${c.tests.length} test(s), class: ${c.kind}`,
    tests: 'Tests',
    error: 'Error',
    cause: 'Likely cause',
    recommendation: 'Recommendation',
    noLlm: 'Categories below are guesses from the failure class; add an API key (or use your agent through MCP) for a deeper analysis.',
    flaky: 'Flaky tests',
    flakyHead: ['Test', 'Grade', 'Runs', 'Failed', 'Retried', 'Flips'],
    reasonRetry: 'passed on retry',
    reasonMixed: 'passes and fails on the same code',
    trends: 'Trends',
    passRate: 'Pass rate of recent runs',
    newFailures: 'New failures (passed in the previous run)',
    fixed: 'Fixed since the previous run',
    slowest: 'Slowest tests (latest run)',
    healedInRun: 'Passed on a fallback locator (healed during the run; review with q-ace heal)',
    category: { 'product-bug': 'Product bug', 'test-bug': 'Test bug', environment: 'Environment issue', flaky: 'Flaky', data: 'Data issue', unknown: 'Unknown' } as Record<Category, string>,
    llm: (m: string, i: number, o: number, e: boolean) => `Analysis by ${m}: ${i} input / ${o} output tokens${e ? ' (estimate)' : ''}.`,
  },
  he: {
    title: 'תובנות Q-Ace',
    summary: 'סיכום',
    runInfo: (n: number, tests: number, failed: number, flaky: number) => `נבדקו ${n} הרצות: ${failed} כשלונות במצטבר; ${tests} טסטים בהרצה האחרונה; ${flaky} טסטים לא יציבים בחלון ההיסטוריה.`,
    noHistory: 'עדיין אין היסטוריית הרצות. הריצו קודם את הטסטים עם "q-ace run".',
    allGreen: 'אין כשלונות בהרצות שנותחו.',
    clusters: 'אשכולות כשלונות',
    cluster: (c: Cluster) => `${c.count} כשלונות ב-${c.tests.length} טסטים, סוג: ${c.kind}`,
    tests: 'טסטים',
    error: 'שגיאה',
    cause: 'סיבה סבירה',
    recommendation: 'המלצה',
    noLlm: 'הקטגוריות להלן הן ניחוש לפי סוג הכשל; הוסיפו מפתח API (או השתמשו בסוכן שלכם דרך MCP) לניתוח מעמיק יותר.',
    flaky: 'טסטים לא יציבים',
    flakyHead: ['טסט', 'ציון', 'הרצות', 'נכשל', 'ניסיונות חוזרים', 'התהפכויות'],
    reasonRetry: 'עבר בניסיון חוזר',
    reasonMixed: 'עובר ונכשל על אותו קוד',
    trends: 'מגמות',
    passRate: 'אחוז הצלחה בהרצות אחרונות',
    newFailures: 'כשלונות חדשים (עברו בהרצה הקודמת)',
    fixed: 'תוקנו מאז ההרצה הקודמת',
    slowest: 'הטסטים האיטיים ביותר (הרצה אחרונה)',
    healedInRun: 'עברו בזכות locator חלופי (החלמה בזמן ריצה; לבדיקה עם q-ace heal)',
    category: { 'product-bug': 'באג במוצר', 'test-bug': 'באג בטסט', environment: 'בעיית סביבה', flaky: 'לא יציב', data: 'בעיית נתונים', unknown: 'לא ידוע' } as Record<Category, string>,
    llm: (m: string, i: number, o: number, e: boolean) => `הניתוח בוצע על ידי ${m}: ${i} טוקני קלט / ${o} פלט${e ? ' (הערכה)' : ''}.`,
  },
};

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const firstLine = (s: string) => s.split('\n').find((l) => l.trim())?.trim().slice(0, 200) ?? '';

export function renderInsights(i: Insights): string {
  const t = T[i.lang];
  const L: string[] = [`# ${t.title}`, ''];
  if (i.runs.length === 0) return [...L, t.noHistory, ''].join('\n');
  L.push(`## ${t.summary}`, '', t.runInfo(i.runs.length, i.totals.tests, i.totals.failed, i.totals.flaky), '');
  L.push(`## ${t.clusters}`, '');
  if (i.clusters.length === 0) L.push(t.allGreen, '');
  else {
    if (!i.llm) L.push(`> ${t.noLlm}`, '');
    i.clusters.forEach((c, n) => {
      L.push(`### ${n + 1}. ${t.category[c.category]} — ${t.cluster(c)}`, '', `- ${t.tests}: ${c.tests.slice(0, 8).join(', ')}${c.tests.length > 8 ? ', ...' : ''}`, `- ${t.error}: \`${firstLine(c.representative.message).replace(/`/g, "'")}\``);
      if (c.cause) L.push(`- ${t.cause}: ${c.cause}`);
      if (c.recommendation) L.push(`- ${t.recommendation}: ${c.recommendation}`);
      L.push('');
    });
  }
  if (i.flaky.length > 0) {
    L.push(`## ${t.flaky}`, '', `| ${t.flakyHead.join(' | ')} |`, `|${t.flakyHead.map(() => '---').join('|')}|`);
    for (const f of i.flaky) L.push(`| ${cell(f.testKey)} | ${f.grade} | ${f.runs} | ${f.failed} | ${f.retried} | ${f.flips} |`);
    L.push('', `_${[...new Set(i.flaky.flatMap((f) => f.reasons))].map((r) => (r === 'retry' ? t.reasonRetry : t.reasonMixed)).join('; ')}_`, '');
  }
  L.push(`## ${t.trends}`, '');
  if (i.trend.length > 0) L.push(`${t.passRate}: ${i.trend.map((p) => `${Math.round(p.passRate * 100)}%`).join(' → ')}`, '');
  if (i.newFailures.length) L.push(`**${t.newFailures}:** ${i.newFailures.join(', ')}`, '');
  if (i.fixed.length) L.push(`**${t.fixed}:** ${i.fixed.join(', ')}`, '');
  if (i.healedInRun?.length) L.push(`**${t.healedInRun}:** ${i.healedInRun.map((x) => x.testKey).join(', ')}`, '');
  if (i.slowest.length) L.push(`**${t.slowest}:** ${i.slowest.map((s) => `${s.testKey}${s.project ? ` [${s.project}]` : ''} (${(s.durationMs / 1000).toFixed(1)}s)`).join(', ')}`, '');
  if (i.llm) L.push(`_${t.llm(i.llm.model, i.llm.inputTokens, i.llm.outputTokens, i.llm.estimated)}_`, '');
  return L.join('\n');
}
