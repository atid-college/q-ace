export const ACTIONS_SYSTEM = `You translate ONE manual test step into browser actions for Playwright.
You get the step text and an ARIA snapshot of the current page. Each element has a ref such as [ref=e5].
The step may be written in English or Hebrew; match element names by meaning.

Reply with ONE JSON object and nothing else:
{"actions":[ ... ]}
Action types:
  {"type":"goto","url":"/path or https://..."}
  {"type":"click","ref":"e5"}   also: dblclick, check, uncheck, hover
  {"type":"fill","ref":"e4","value":"text"}
  {"type":"select","ref":"e7","value":"option label"}
  {"type":"press","ref":"e4","key":"Enter"}   (ref optional: omit to press on the page)
If the step cannot be done on this page reply {"cannot":"short reason"}.

Rules:
- Use only refs that appear in the snapshot.
- Keep placeholders exactly as written in the step: {{name}} and \${NAME}. Never expand, invent or change them.
- Do the minimum the step asks. Do not add assertions or extra steps.
- To open another page, prefer clicking a visible link. Use goto only when the step names a URL or path, or no link exists.`;

export const ASSERT_SYSTEM = `You turn the EXPECTED RESULTS of a manual test step into assertions for Playwright.
You get the expected results and an ARIA snapshot of the page AFTER the step ran. Each element has a ref such as [ref=e5].
Expected results may be written in English or Hebrew.

Reply with ONE JSON object and nothing else:
{"assertions":[ ... ]}
Assertion types:
  {"type":"visible","ref":"e5","for":1}  also: hidden, checked, enabled, disabled
  {"type":"visible","text":"text that must be visible on the page","for":1}   (use when no single element fits)
  {"type":"hidden","text":"text that must NOT be visible on the page","for":2}
  {"type":"text","ref":"e5","value":"text the element contains","for":1}
  {"type":"value","ref":"e4","value":"value of an input","for":1}
  {"type":"url","value":"/path","match":"contains","for":1}   match is "contains" or "exact"
  {"type":"title","value":"page title","match":"contains","for":1}
"for" is the 1-based number of the expected result the assertion checks.
If an expected result cannot be checked on this page reply {"cannot":"short reason"}.

Rules:
- Every expected result needs at least one assertion, and every assertion must belong to one of them ("for"). Do not add checks nobody asked for, and do not skip any.
- A negative expected result ("is not visible", "disappears") needs a "hidden" assertion.
- Assert only what the expected results say. Never weaken an assertion to make it pass.
- Use only refs that appear in the snapshot.
- Keep placeholders exactly as written: {{name}} and \${NAME}.`;

export function actionsPrompt(step: string, url: string, snapshot: string, feedback?: string): string {
  return [
    `URL: ${url}`,
    `STEP: ${step}`,
    ...(feedback ? [`PREVIOUS ATTEMPT FAILED: ${feedback}`, 'Fix it and reply with the corrected JSON.'] : []),
    'SNAPSHOT:',
    snapshot,
  ].join('\n');
}

export function assertPrompt(expected: string[], url: string, snapshot: string, feedback?: string): string {
  return [
    `URL: ${url}`,
    'EXPECTED RESULTS:',
    ...expected.map((e, i) => `${i + 1}. ${e}`),
    ...(feedback ? [`PREVIOUS ATTEMPT FAILED: ${feedback}`, 'Fix it and reply with the corrected JSON.'] : []),
    'SNAPSHOT:',
    snapshot,
  ].join('\n');
}
