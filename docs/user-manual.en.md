# Q-Ace 2.0 - User Manual

Hebrew version: [user-manual.he.md](user-manual.he.md)

Q-Ace lets you write test cases the way a test design document does, in YAML, and turns them once into plain Playwright code. After that, tests run as ordinary Playwright with no LLM and no API key.

## 1. What Q-Ace is and how it works

1. You write test cases in YAML (English or Hebrew), for example `Click "Login"` or `The user name is displayed`.
2. `q-ace compile` opens a real browser, asks an LLM only for steps it cannot resolve by itself, checks every action and assertion in the browser, and writes `tests/generated/*.spec.ts`.
3. `q-ace run` runs those files with Playwright. You get the standard HTML Report and Trace Viewer, and each YAML step appears as a `test.step`.
4. When the app changes and a test breaks, `q-ace heal` repairs locators and flows from stored fallbacks or the LLM.

The YAML is the source of truth. The generated code and `q-ace.lock.json` are build artifacts that you commit to git; the lock file is the compile cache, so a second `compile` with unchanged YAML makes zero LLM calls.

### Rules to know

- A normal run and CI never need an LLM or an API key.
- Assertions are never healed. A failing assertion may be a real product bug, so Q-Ace reports it and never rewrites it.
- Secrets such as `${PASSWORD}` are sent to an LLM only as placeholders, never as values.
- Web testing only, on Playwright.

### Requirements

| Item | Requirement |
| --- | --- |
| Node.js | 22.13 or newer |
| Playwright | `@playwright/test` ^1.65.0, installed by you (peer dependency) |
| Browsers | `npx playwright install chromium` |
| LLM for compiling | an API key (Gemini, Anthropic, OpenAI, OpenRouter or any OpenAI-compatible endpoint), a subscription to Claude, Codex, GitHub Copilot or Kiro, or your own coding agent through MCP |

## 2. Installation and first project

### Quick setup (recommended)

Install Node.js 22.13 or newer, then run:

```
npm create q-ace@latest
```

With a copy of the Q-Ace folder (no npm needed for Q-Ace itself) double-click `setup.bat` (`sh setup.sh`). Either way a setup wizard opens in your browser, in English or Hebrew: choose the project folder, the browsers to download, whether to copy the demo shop (a small local web shop to test), whether to also add its ready-made example tests (off by default, so the project stays clean) and, optionally, your coding agent. The demo shop's `app` folder also has `spec.md` (its specification) and `openapi.yaml` (its API), to try creating a suite from a document. The API tests that need a signed-in customer read `API_KEY` and `API_PASSWORD`; setup adds both demo values to `.env` when you copy the demo shop. For your own application, add such variables to `.env` (in the UI: **Settings**). It installs Q-Ace and Playwright into the project, creates the project files and `.env`, and ends with a button that opens Q-Ace. Add your API key there under **Settings**. The terminal window stays open behind the browser: keep it open while you work, closing it stops the wizard and Q-Ace.

To answer the questions in the terminal instead, add `--cli`: `npm create q-ace@latest -- --cli` or `setup.bat --cli`.

In the new project, double-click `q-ace-ui.bat` (`./q-ace-ui.sh`) to open the UI again. To update Q-Ace in a project, run the setup again with the same folder: your files are not overwritten. The one exception: a `playwright.config.ts` that you never edited is replaced with the current default (`q-ace init` does the same). The setup also writes into it the browsers you chose, so choose **Chromium, Firefox and WebKit** again if the project uses all three.

Without questions, for example:

```
npm create q-ace@latest my-tests -- --browsers all --agent claude --yes
setup.bat C:\Projects\my-tests --browsers all --agent claude --yes
```

`setup.bat --help` (`npm create q-ace@latest -- --help`) lists the options. To give Q-Ace to someone who does not have the repository, run `npm run release` in it, zip `release/q-ace-installer` and send it; they double-click `setup.bat` inside.

### Manual setup

Run these inside a clean project folder of your own, never a system folder, because `q-ace init` writes files into the current folder:

```
npm i -D @q-ace-dev/cli @playwright/test
npx playwright install chromium
npx q-ace init
```

`q-ace init` creates the config, an example suite, a Playwright config and `.env.example`, and adds `"type": "module"` to `package.json` (generated tests need it). Existing files are kept, never overwritten. The new `q-ace.config.json` already lists `codeStyle` and `inRunHeal`, so you only change their values. The new `playwright.config.ts` waits up to 5 seconds for an element (`actionTimeout` for actions, `expect.timeout` for checks). It declares only Chromium; `--browsers all` declares Chromium, Firefox and WebKit, so install all three first (`npx playwright install`). Running `q-ace init` again never removes browsers unless you pass `--browsers`. Add `--agent claude|codex|copilot|cursor` to set up MCP mode, and `--ci github|gitlab|jenkins|azure|docker` to write CI templates.

Copy `.env.example` to `.env` and fill in the values. `.env` must never be committed.

```
GEMINI_API_KEY=
# ANTHROPIC_API_KEY=
# OPENAI_API_KEY=
BASE_URL=
PASSWORD=
```

The key is needed only for `q-ace compile`. Running tests needs no key.

### Configuration: q-ace.config.json

| Key | Meaning | Default |
| --- | --- | --- |
| `suitesDir` | folder of YAML suites | `suites` |
| `outDir` | where generated specs are written | `tests/generated` |
| `lockFile` | compile cache | `q-ace.lock.json` |
| `baseURL` | used when a suite has none; may contain `${ENV_VAR}` | none |
| `testIdAttribute` | attribute used by `getByTestId` | `data-testid` |
| `inRunHeal` | opt-in healing during a run (see section 5) | `false` |
| `llmHeal` | opt-in LLM healing during a run (see section 5) | off |
| `codeStyle` | `standard`, or `pom` for one page class per page (see section 4) | `standard` |
| `history` | `{ path, keep, artifacts }` for the run history database; `artifacts` is how many of the newest runs keep their Playwright report and traces (0 turns it off) | 500 runs, 20 with reports |

### LLM settings: the file .env

The provider, the model and the API key are all set in one place: `.env` (or in the UI under Settings, which edits that file). In CI, set them as environment variables. Restart the UI after editing `.env` by hand.

| Variable | Meaning | Default |
| --- | --- | --- |
| `Q_ACE_PROVIDER` | with an API key: `gemini`, `anthropic`, `openai`, `openrouter`, `openai-compatible`. With a subscription: `claude-code`, `codex`, `copilot`, `kiro` | `gemini` |
| `Q_ACE_MODEL` | model name | `gemini-3.5-flash-lite`, `claude-sonnet-5-5`, `gpt-5-mini`, `openrouter/auto` per provider; `codex`, `copilot` and `kiro` use the tool's own default |
| `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` | the key of the provider you chose | none |
| `CODEX_API_KEY`, `COPILOT_GITHUB_TOKEN`, `KIRO_API_KEY` | optional: a key instead of the tool's login | none |
| `Q_ACE_BASE_URL` | required for `openai-compatible` (Ollama, LM Studio, Azure) | none |
| `Q_ACE_API_KEY` | key for `openai-compatible`, if it needs one | none |

### Use your Claude subscription (claude-code)

If you have a Claude subscription, Q-Ace can use it instead of an API key. Install [Claude Code](https://claude.com/claude-code), run `claude` once and log in, then choose the provider in `.env`:

```
Q_ACE_PROVIDER=claude-code
```

Everything that uses an LLM then works this way, from the command line and from the UI: `compile`, `heal`, `analyze`, `from-spec` and `discover`. The default model is `claude-sonnet-5-5`; change it with `Q_ACE_MODEL`.

- Q-Ace runs `claude -p` once for every question, with all tools turned off. It is usually slower than calling an API.
- The calls count against the usage limits of your subscription. `discover --explore` makes many of them.
- `ANTHROPIC_API_KEY` in `.env` is not passed to Claude Code, so you are not billed per token by mistake.
- If Claude Code is not found, set `Q_ACE_CLAUDE_PATH` to the full path of the executable.
- It is meant for your own computer. For CI use an API key, or see the Claude Code documentation about `claude setup-token`.

### Use Codex, GitHub Copilot or Kiro

These work like `claude-code`: Q-Ace runs the tool's command line program once for every question, with its tools turned off. Install the program, log in once, and set `Q_ACE_PROVIDER` in `.env` (or in the UI under Settings).

| Provider | Install | Log in | Or set a key in `.env` |
| --- | --- | --- | --- |
| `codex` (ChatGPT subscription) | `npm install -g @openai/codex` | `codex login` | `CODEX_API_KEY`: an OpenAI API key, billed per use |
| `copilot` (GitHub Copilot) | `npm install -g @github/copilot` | `copilot login` | `COPILOT_GITHUB_TOKEN`: a fine-grained GitHub token with the "Copilot Requests" permission (classic tokens do not work) |
| `kiro` (Amazon Kiro) | see [Kiro CLI](https://kiro.dev/docs/cli/) | `kiro-cli login` | `KIRO_API_KEY`: created at app.kiro.dev, Pro plans and above. A saved login takes precedence over it |

- Restart the terminal and the UI after installing, so that the program is found. If it still is not, set `Q_ACE_CODEX_PATH`, `Q_ACE_COPILOT_PATH` or `Q_ACE_KIRO_PATH` to its full path.
- `Q_ACE_MODEL` is optional. Leave it empty to use the tool's default model.
- `copilot` and `kiro` do not report token numbers, so Token usage shows estimates for them.
- These three providers are new. If one fails, the message shows what the tool printed.

### Use OpenRouter

One key for many models:

```
Q_ACE_PROVIDER=openrouter
OPENROUTER_API_KEY=your-key
Q_ACE_MODEL=openrouter/auto
```

For a specific model, copy its name from openrouter.ai into `Q_ACE_MODEL`.

Check what compiling would cost before spending anything:

```
npx q-ace estimate
```

## 3. Writing YAML suites

Put one or more suite files in `suites/*.yaml`. Add this first line for auto-completion in VS Code:

```yaml
# yaml-language-server: $schema=../packages/core/schemas/suite.schema.json
```

### Suite structure

```yaml
suite: Login
baseURL: ${BASE_URL}
tags: [smoke]
flows:
  login:
    - Enter "{{email}}" in the email field
    - Enter "${PASSWORD}" in the password field
    - Click "Login"
tests:
  - id: TC-001
    title: Valid login
    priority: high
    data:
      rows:
        - { email: user@example.com, firstName: Dana }
    steps:
      - Navigate to the login page
      - use: login
      - step: Open the profile menu
        expect: The user name "{{firstName}}" is displayed
```

| Key | Meaning |
| --- | --- |
| `suite`, `baseURL`, `tags` | suite name, base address (supports `${ENV_VAR}`), tags used to filter runs |
| `flows` | named reusable step lists, compiled once and called with `use: <flow>`; a flow cannot call another flow |
| `mocks` | network mocks for every test in the suite |
| `data` | default data for tests that define none |
| `tests[]` | `id`, `title`, `priority` (low, medium, high, critical), `tags`, `steps`, optional `data` |

### Steps

- A plain string: `Click "Save"`.
- `{ step, expect }`: an action followed by the expected result, which becomes assertions.
- `{ expect }`: a verification with no action. A plain step worded as a check, such as `The text "Total $21.20" is displayed`, is treated the same way.
- `{ use: flow }`: runs a flow.
- `{ api: ... }`: an HTTP call (below).

Common steps are resolved without an LLM: navigating to a URL or path, clicking a quoted name, filling a named field, `"X" is displayed`, and `URL contains X`, in English and Hebrew. Everything else goes to the LLM once and is cached by step hash.

Write names exactly as they appear on screen, in quotes. Keep one action per step.

### Data and placeholders

Use `{{name}}` for data values. Each field of a data row is a variable. Choose one source per `data` block:

- `rows`: inline rows. One `test()` is generated per row.
- `from: data/users.csv` (also `.json`, `.xlsx`): column names must equal the placeholders. `.xlsx` needs the optional package `read-excel-file`.
- `fake`: `{ describe, rows, seed, kind }`. A positive recipe is written once by the LLM and generated locally with a seed, so values are reproducible (`@faker-js/faker` is optional; `locale: he` gives Hebrew names). `kind: negative` writes invalid inputs and boundary values once into `data/generated/<test-id>.json`; commit that file.

Data is embedded in the generated spec, so a run needs no loader. After editing a data file, run `q-ace compile` again (no LLM calls are needed).

### API steps

```yaml
- api:
    method: POST
    url: /api/login
    json: { email: "{{email}}", password: ${PASSWORD} }
    expect: { status: 200, json: { token: { exists: true } } }
    save: { token: token }
- api:
    url: /api/orders
    headers: { Authorization: "Bearer {{token}}" }
    expect: { status: 2xx, json: { items.0.id: 5 } }
```

API steps use no LLM and share cookies and `baseURL` with the UI steps of the same test. `save` makes a value available as `{{name}}` in later steps. `q-ace compile` runs each API step once to verify it, so the system under test must be up and the call must be safe to repeat. A wrong response fails as an assertion and is never healed.

### Mocks

`mocks` is a list. Each item is either a declarative mock, `{ method, url, status, json | body, delayMs }`, which needs no LLM, or a sentence such as `GET /api/users returns 500`, which the LLM converts once and stores in the lock file. A path like `/api/users` matches on any host.

## 4. Compile and run

### Validate

```
npx q-ace validate
```

Checks the YAML against the schema and prints the test count per file.

### Compile

```
npx q-ace compile
```

Only steps that are new or changed (by hash) use the LLM. A test whose steps are all cached does not open a browser. Output goes to `tests/generated/`, and the lock file is updated.

| Option | Effect |
| --- | --- |
| `[paths...]` | compile only these suite files or folders |
| `--only <ids...>` | only these test ids |
| `--force` | recompile every step, ignoring the lock file |
| `--headed` | show the browser while compiling |
| `--frozen` | CI check: fail if the YAML is not fully compiled; no LLM, writes nothing. Differences in line endings only (CRLF from git `core.autocrlf`) are ignored |

If an expected result fails in the browser while compiling, the compile reports it as failed. Q-Ace never weakens the assertion, and a test is never removed from the generated code:

- A check that Q-Ace can write without an LLM (an API step, `"X" is displayed`, `URL contains X`) is generated exactly as written, so the test fails when run until the product or the YAML is fixed.
- A step, data or mock that could not be compiled stays in the test as a step that throws, and the error says why (for example that the element was not found). Fix the step and compile again. The UI warns before a run that includes such steps.

When the app changed and an element saved in the lock file is no longer found while compiling, the step is compiled again and marked `~` in the output. A step that names its element (`Click "Save"`) is only matched by that name, and expected results are never changed. A test whose steps are all cached is not opened, so after a big change to the app use `--force`, or `q-ace heal`.

Generated code is flat Playwright by default (`"codeStyle": "standard"`; see POM-lite below). Every YAML step is a `test.step('<step text>')`, with a marker comment such as `// @q-ace TC-001#3 h:ab12f0`. The YAML is the source of truth: hand edits to generated files are overwritten by the next compile, and `--frozen` reports them as out of date. The UI can show and edit this code and warns before overwriting an edit (see section 6); the command line overwrites without asking.

### POM-lite code style (optional)

Set `"codeStyle": "pom"` in `q-ace.config.json` and run `q-ace compile` (no LLM calls). Locators move to one small class per page, grouped by URL path, in `tests/generated/pages/`:

```ts
export class LoginPage {
  constructor(private readonly page: Page) {}

  emailInput = () => this.page.getByRole('textbox', { name: 'Email' });
}
```

Actions and assertions stay in the specs and flows (`await loginPage.emailInput().fill(...)`). Things to know:

- For steps compiled by an older version, `compile` replays them once in the browser to learn which page each element is on, so the application must be running.
- The classes are shared by all suites, so compiling one suite also rewrites the code of the others.
- A step with the same text on two pages has one cache entry; its locator is listed under the page where it was compiled first.
- Healing fixes the step that failed; another step with the same old locator is fixed when it fails.
- Switching back to `standard` and compiling removes the page classes.

A runnable example is in `examples/pom` of the repository.

### Run

```
npx q-ace run
```

All arguments are passed to `playwright test`, for example `npx q-ace run --grep "@smoke" --project chromium`. Results are recorded in the run history (`.q-ace/history.db`). Open the standard report with `npx playwright show-report`.

**Other browsers:** `--project firefox` (or `webkit`) works only if `playwright.config.ts` declares those projects; otherwise Playwright stops with `Project(s) "firefox" not found`. A new project declares only Chromium, with the Firefox and WebKit lines commented out in `playwright.config.ts`, ready to restore; the setup declares what you chose there, and `q-ace init --browsers all` declares all three. A declared browser that is not installed fails every test with `Executable doesn't exist`: install it, or remove its line. In a project that declares no browsers add `projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }, { name: 'firefox', use: { ...devices['Desktop Firefox'] } }, { name: 'webkit', use: { ...devices['Desktop Safari'] } }]` (and `import { defineConfig, devices }`), then run `npx playwright install firefox webkit`. Without `--project`, all declared projects run, in parallel. In the Runs screen choose **All browsers**; tick **One at a time** to run one test at a time, so the browsers run one after the other (the same as `--workers=1` on the command line). The Runs screen lists only the projects found in the config.

**API tests run once:** a test made only of API calls does not depend on a browser, so compile tags it `@api-only` and the `api` project of `playwright.config.ts` runs it once, also when you choose a browser. Tests that mix API and page steps still run in every chosen browser. New projects have the `api` project, and an unedited config of an older project gets it when you run the setup or `q-ace init` again. If you edited the config, add `{ name: 'api', grep: /@api-only/ }` to `projects`, add `grepInvert: /@api-only/` to each browser project, and compile again.

A typical loop: edit YAML, `q-ace compile`, `q-ace run`, commit the YAML, the generated specs and `q-ace.lock.json` together.

**Tests without code.** Playwright knows only the generated files, so a YAML test whose code was never written (or is older than the YAML) would be missing from the run. After the run, `q-ace run` lists such tests by suite; run `q-ace compile` and then run again. This needs no LLM and does not change the exit code. The UI says the same in the run output, and asks before the run.

**Is the app running?** Before compiling and before running, Q-Ace asks the suite's `baseURL`. If nothing answers there, it stops at once with `The app at <address> is not available. Is the server running?` and nothing is compiled or run (also from the UI). Any answer counts, including an error page. The check is skipped for suites with mocks, for runs whose `playwright.config.ts` has a `webServer`, and when `Q_ACE_SKIP_APP_CHECK=1` is set.

## 5. Healing, CI, analysis and token usage

### Healing

```
npx q-ace heal            # suggest only: writes a report
npx q-ace heal --apply    # writes the fix to the lock file and specs
npx q-ace run --heal suggest
```

Failures are classified as locator, assertion, timeout, app-error, environment, not-compiled (a step that has no compiled code: fix it and compile) or unknown. Only locator problems are healed. Order of work: stored fallback locators first (no LLM), then the LLM with the step intent, the old code, the error and the page snapshot, then a re-check of the step's expected results. If an expected result still fails, the finding is reported as a possible real bug and nothing changes. The report is written to `.q-ace/heal/latest.html` and `latest.json`.

**An app that only `webServer` starts.** The app that Playwright starts for the test run is stopped when the run ends. When your Playwright config has a `webServer`, healing (`q-ace ci`, `q-ace heal`, the UI and MCP) starts it again, keeps it running until healing is over and then stops it. An app that already answers is used as it is, also with `reuseExistingServer: false`. The config's `globalSetup` is not run for this. If the app cannot be started, Playwright's error is shown and the steps that need the app are not healed.

`--apply` repeats run and heal for up to 3 rounds (`--rounds n`). `--from report.json` reuses an existing Playwright JSON report.

### In-run healing (optional)

Set `"inRunHeal": true` in `q-ace.config.json` and run `q-ace compile` (no LLM calls). During a run, if a primary locator does not match, the stored fallbacks are tried. The test passes and is marked "healed". The proposal is saved in `.q-ace/heal/inrun.json`; apply it with `q-ace heal --apply`, `q-ace ci --heal apply` or the Healing screen of the UI. Assertions are never wrapped, and no LLM is used during a run unless you turn it on (below). Timeouts can be tuned with `Q_ACE_HEAL_PRIMARY_MS` (default 5000) and `Q_ACE_HEAL_FALLBACK_MS` (default 3000).

### LLM healing during a run (optional)

When no stored locator works, an LLM can look for the element while the test is running. It is off by default. Turn it on in the UI (**Settings** > **LLM healing during the run**) or in `q-ace.config.json`, then compile again:

```
"llmHeal": { "enabled": true, "onHeal": "pass", "inCI": false, "maxPerRun": 5 }
```

| Setting | Meaning | Default |
|---|---|---|
| `enabled` | turns it on (this also turns on in-run healing) | `false` |
| `onHeal` | result of a test the LLM healed: `pass` (marked healed) or `fail` (until you approve the fix) | `pass` |
| `inCI` | also use it in CI | `false` |
| `maxPerRun` | most LLM calls in one run | `5` |

For a single run, `q-ace run --llm-heal` turns it on and `q-ace run --no-llm-heal` turns it off. `--llm-heal` also works in CI, and needs code that was compiled with `inRunHeal` or `llmHeal.enabled`.

It uses the LLM from your `.env`, and secrets are sent only as placeholders. The LLM only chooses the element: the action, its value and every assertion stay the same. It is not asked when the element is on the page but cannot be used (for example a disabled button), because that may be a real bug. The fix waits for your approval in the Healing screen or with `q-ace heal --apply`. If an assertion fails afterwards, the fix is discarded. A step without an expected result has nothing to check the choice, so review such fixes carefully, or use `"onHeal": "fail"`.

### CI

```
npx q-ace init --ci github gitlab
npx q-ace ci --heal off
```

`q-ace ci` runs the `--frozen` check, runs the tests with list, HTML, JUnit and JSON reporters, and optionally heals (`--heal off|suggest|apply`). Exit code 0 means a green build. It writes `.q-ace/ci/summary.md` (also appended to `$GITHUB_STEP_SUMMARY`) and, in apply mode, `.q-ace/ci/pr-body.md`. Templates exist for GitHub Actions, GitLab CI, Jenkins, Azure DevOps and Docker. The templates use the Playwright image that matches your installed `@playwright/test`. Existing files are kept, so after upgrading Playwright change the image tag in them yourself. Healing in CI needs an API key; plain runs do not.

### Root cause analysis

```
npx q-ace analyze --lang en --runs 3
```

Clusters failures by fingerprint, lists flaky tests, new failures and fixes against the previous run, the pass-rate trend and the slowest tests, with a stability grade from A to F. It works without an LLM; with an API key one extra call refines category, cause and recommendation in the chosen language (`en` or `he`). Use `--no-llm` to skip it and `--json` for machine output. The report is saved in `.q-ace/analyze/latest.md`.

### Token usage

```
npx q-ace estimate
npx q-ace usage
```

`estimate` counts steps that are cached, deterministic or need the LLM, and prices them across models. `usage` shows tokens by model and by command and the savings from cache hits. Prices come from a bundled table that you can override in `./pricing.json`. For `claude-code`, the cost shown is what the same tokens would cost through the API; with a subscription you are not charged per token. MCP-mode numbers are estimates.

## 6. Management UI, MCP, import and discover

### Management UI

```
npx q-ace ui
```

Starts a local server on `127.0.0.1` (default port 4173; `--port n`, `--no-open`) and prints an address with an access token. Open that address; the token sets a cookie, and other requests need it. Nothing is served beyond localhost.

| Screen | What you do there |
| --- | --- |
| Suites | list suites (the tags of each are folded under a "Tags" line that opens on click), edit YAML with live validation, view and edit the generated Playwright code, create (blank, from a crawl, a specification or an API description), delete, compile, run, import |
| Runs | two tabs. **Current run**: pick suites or single test cases, run or compile them, watch live output (search it, or keep only the matching lines), cancel, open the Playwright report and Trace Viewer. **Browser** left on the default runs every project in `playwright.config.ts` (the list is shown in the box). **Execution**: in parallel (optionally with a number of workers; empty uses the config value) or one test at a time. **Record traces** keeps a Trace Viewer trace for each failed test, and **Record video** attaches a video of each browser test to the report. The page starts with Chromium, Show the browser, traces and video on. A message appears when a run ends. **Run history**: charts and the list of past runs (see below) |
| Healing | choose which tests to look into (the failures of the last run, a chosen few of them, or all tests) and a browser; the page shows live progress and a running timer. Review before/after code, approve or reject each proposal. The same step failing in several browsers is one finding. A test stops at its first failure, so when a locator is healed, every other step of the suite that uses exactly the same locator gets the same proposal; a different broken locator is found by running Healing again. A failed expected result (assertion) is reported but never changed: if the change is intended, edit the expected result in the suite and compile |
| Insights | the `q-ace analyze` result, optionally refined by the LLM |
| Token usage | usage by model and command and estimated savings; filter by Today (since midnight) / Last day (24 hours) / Last week / Last month, or by a date range (From / To, both days included); Reset data deletes the whole usage log after a confirmation (it cannot be undone) |
| Settings (gear icon) | the values of `.env` (secret values are never shown), and the code style (`codeStyle` in `q-ace.config.json`): Standard or POM-lite, applied at the next compile |
| Docs (book icon) | this manual, in the language of the interface, with a table of contents and search |

#### Run history

The **Run history** tab of the Runs screen starts with an overview of the last 15, 30, 60 or 200 runs:

- Key numbers: pass rate of the latest run and of the whole range, runs with no failure, number of failures, flaky tests and average run duration.
- Charts: pass rate over time, results per run (passed, failed, flaky, skipped), run duration, a stability grid (each failing or flaky test across the last 30 runs), the most failing tests, the slowest tests, failure types, and a comparison between browsers when more than one ran.
- Point at a bar or a point to see its values. Click it to open that run in the list.

Below the charts is the list of runs. Open a run to see its tests. Each run has **Open the Playwright report** and **Open in Trace Viewer**; a test that has a trace also has its own **Open trace** button.

Playwright overwrites `playwright-report/` and `test-results/` on every run, so Q-Ace copies both to `.q-ace/runs/<run number>/` when a run ends. The newest 20 runs keep their copy; change that with `history.artifacts` in `q-ace.config.json` (videos make reports large). The buttons are disabled for runs recorded before this feature, for older runs, and for runs without an HTML report or trace. Traces exist only when Playwright recorded them, for example with **Record traces**.

#### Managing suites in the Suites screen

- **New / Rename / move / Duplicate:** Rename / move has two fields: the suite name (what the list shows) and the file path. For the path, enter a path without extension; use `/` for subfolders (for example `auth/login`, up to 4 levels, letters, digits, `-` and `_`). Renaming also removes the old generated spec if the file name changes; compile again afterwards.
- **Unique file names:** generated specs are named after the file name only, so two suites with the same file name in different folders are refused.
- **Download / Upload:** Download saves the YAML file; Upload accepts `.yaml` or `.yml` (up to 2 MB) and refuses invalid suites with the list of issues.
- **Filter test cases:** the box above the list filters by test id, title, suite name, tag or priority; the two drop-downs narrow by priority and by tag. The list then shows only the matching test cases under each suite.
- **Test cases inside the open file:** above the editor, "Test cases in this file" lists every test of the YAML you are editing (it follows your edits). Filter it by text, priority or tag; click a test to jump to it in the editor. To run single test cases, use the Runs screen.
- **Compile:** you stay on the suite, on the **Playwright code** tab, which shows the compile output and then the new code.
- **Suite status:** **compiled** means every step is compiled and every test has up-to-date generated code; **tests to compile** counts the tests that have none, even if their steps are cached from another test (for example a duplicated suite). Press **Compile**.
- **Run from the Runs screen:** on the **Current run** tab, the left column shows the suites folder as a tree. Open a suite to see its test cases and check one, several, or whole suites, also across suites; **Run selected** runs exactly those. With nothing checked, **Run** runs what the filter shows (search by text or by ids separated with commas, priority, tags), or everything. **Compile** works on one suite when all checked tests are in it, otherwise on all. Browser options, output and reports are in the right column.
- **Drafts:** unsaved edits are kept in the browser (local storage) per suite. They survive switching suites, leaving the screen and reloading; the list shows an "unsaved draft" badge, and the draft moves along when you rename. Save or delete clears it.

#### Viewing and editing the Playwright code

Open a suite and switch from **YAML** to **Playwright code**.

- The files of the suite are listed: the spec, the flows and, with POM-lite, the page classes it uses.
- The code opens read-only. Press **Edit code**, change it and **Save** (Ctrl+S). After saving, Playwright loads the file and reports a syntax or import error if there is one.
- A file you changed is marked **edited by hand**. Runs use your version.
- Compiling, approving a healing proposal or renaming the suite from the UI asks first when it would overwrite such a file. `q-ace compile` and `q-ace heal --apply` on the command line do not ask, and `--frozen` and `q-ace ci` report the file as out of date.
- **Restore generated code** throws your edit away.
- To keep a change for good, make it in the YAML and compile.

The UI runs one job at a time (run, compile or heal); a second start is refused until the first finishes. Switch between English and Hebrew (right-to-left) and light or dark mode from the header. Dialogs are in-page and the backdrop does not close them; Esc cancels.

### MCP mode: use your own coding agent

If you already pay for Claude Code, Codex, Copilot or Cursor, you can compile without an API key:

```
npx q-ace init --agent claude
```

This registers the `q-ace mcp` server in the agent's configuration and adds a compile command or skill and an `AGENTS.md` section. Then ask the agent to compile your suites. Q-Ace provides the browser, the verification and the lock file; the agent answers the questions the LLM would have answered. Tools include `get_pending_steps`, `start_test`, `try_actions`, `try_assertions`, `abort_test`, `estimate`, `usage`, `get_failures`, `start_heal`, `apply_heal` and `analyze`. `get_pending_steps` marks a test **compiled** only when its code has been written. A test whose steps are all cached (for example, they are shared with another test) but has no code yet is listed as **not generated yet**; `start_test` writes the code without any questions. Token numbers in this mode are estimates and count against your agent subscription limits. Use `q-ace mcp --headed` to watch the browser.

### Import existing test cases

```
npx q-ace import cases.xlsx --dry-run
npx q-ace import cases.xlsx --out suites/imported.yaml
```

Converts a table with one row per step into a YAML suite, with no LLM. Supported: CSV, `.xlsx`, Xray CSV and JSON, TestRail XML and CSV, and Qase JSON. Columns recognized (English and Hebrew): ID, Title, Step, Expected, Priority, Tags. If a header is not recognized, map it: `--map expected="Expected Result"`. Other options: `--name`, `--force` (overwrite). Preconditions become a comment above the test, and warnings list anything skipped. The same function is the Import button in the UI. Review the YAML, add a `baseURL`, then compile.

### From a specification: tests for the requirements of a document

```
npx q-ace from-spec docs/shop.md --list
npx q-ace from-spec docs/shop.md --base-url https://your-app.example
```

Reads a `.md`, `.txt`, `.docx` or `.pdf` document (`-` reads pasted text), splits it into requirements and asks the model for tests for each one. The whole document is sent along every time, so a name or a rule stated under one requirement is also known when writing the tests of another (in a document over 40,000 characters only the introduction goes along, and a warning says so). Run `--list` first: it shows the split without any LLM call. Requirements written with an id (`REQ-1`, `FR-2.1`, `US-3`) keep it. Every test is tagged with its requirement and the file starts with a coverage list, so `npx q-ace run --grep "@REQ-1"` runs the tests of one requirement (it also matches `@REQ-10`). Points the document leaves open are listed as unclear instead of being guessed. Other options: `--only REQ-1,REQ-2`, `--tests-per-requirement auto|n`, `--out`, `--name`, `--dry-run`, `--force`. The document text is sent to your LLM provider; only environment secrets are masked. In the UI: New suite, then "From a specification". Review the draft before compiling.

For `.docx` and `.pdf`, check what was read with `--text` (the UI shows it in a box you can edit). Pictures and scanned pages are not read, and a PDF with several columns may come out mixed; prefer `.docx` when you have both. `.pdf` needs the optional package `unpdf`, installed with Q-Ace by default.

### From an API description: API tests from OpenAPI / Swagger

```
npx q-ace from-openapi openapi.yaml --list
npx q-ace from-openapi http://localhost:3000/openapi.json --tag orders
```

Reads an OpenAPI 3 or Swagger 2.0 document (a JSON or YAML file, or an address) and writes one API test for each operation. No LLM and no API key. Run `--list` first: it shows each operation, whether it will be written and, if not, why. Narrow it with `--tag`, `--path /orders` or `--only listOrders,"GET /users"`.

**Compiling sends every request to your application**, and so does every run. That is why only GET operations are written. `--include-writes` adds POST, PUT, PATCH and DELETE (tagged `@write`); use it only against a test environment.

Values come from the examples and defaults in the document. If a required one is missing, the operation is left out and listed at the top of the file; you can add that test by hand. Each test checks the success status, the content type and the required fields the document states. Authentication is written as `${API_TOKEN}`, `${API_KEY}` or `${API_BASIC_AUTH}` (base64 of `user:password`); set them in `.env` before compiling.

The server address comes from the document; `--base-url` replaces it (an address without a path keeps the document's base path, such as `/v2`). If the suite says `${BASE_URL}`, set it to the host only. Check the address, especially for a document you did not write: your credentials are sent there. Other options: `--out`, `--name`, `--dry-run`, `--force`. In the UI: New suite, then the "From OpenAPI" tab.

### Discover: draft suites from a live app

```
npx q-ace discover https://your-app.example --max-pages 20 --depth 3
```

Some pages are reached only through a menu or a button. Add `--menus` (in the UI: **Open menus and tabs to find more pages**) and the crawl also opens menus, submenus, tabs and navigation buttons, and drafts a test for each place they lead to (tagged `@menu`). It does not click anything inside a form or buttons such as Delete, Add, Save or Log out, and while clicking it blocks every request that is not a GET; blocked requests are listed in a warning. An application that changes data on a GET request can still be affected, so prefer a test environment. Menus that open only on mouse hover are not found.


Crawls the app read-only: it opens same-origin links with GET and never clicks, types or submits. Logout, delete and similar links are skipped, and so are links that look like actions that change the app (for example "Add Coffee" or "Remove"): a GET that changes state would change your app during the crawl. A warning lists what was skipped. Pages are therefore drafted in their initial state (an empty cart, for example), and flows that need state, such as a cart with items or the payment page, are not discovered: write them by hand or from a specification. For pages behind a login there are two ways. `--login` logs in once before crawling: it fills the first username/email field and the password field of the login form with `TEST_USER` and `PASSWORD` from `.env` (change the names with `--user-var` and `--password-var`; in the UI tick "Log in first" in the Discover tab; the values come from Settings) and presses the form's button, and this is the only form it ever fills. The values never appear in the draft or reach an LLM: the draft gets a `login` flow with `${TEST_USER}` and `${PASSWORD}` placeholders and every test of a logged-in page starts with `use: login`. If the login form is still shown afterwards, a warning says so and the crawl goes on without it. Alternatively pass `--storage-state <file>` with a Playwright storage-state file you prepared. The draft is written to `suites/discovered.yaml` (use `--force` to overwrite, `--dry-run` to print). With `--llm` it also asks the model for functional tests for each page, sending only the page snapshot with secrets masked. By default (`--tests-per-page auto`) the model decides how many a page deserves, up to 12; `--tests-per-page <n>` (1 to 30) sets the maximum per page. Always review the draft and set `baseURL` before compiling.

### Explore flows: tests of real actions

```
npx q-ace discover https://test.your-app.example --login --explore --flows 5
```

With `--explore` (in the UI: tick "Explore flows" in the Discover tab) the LLM really uses the app, one action at a time: it adds to the cart, fills forms, submits, and sees what happens. Each test is written from steps that were actually performed, and an expected result is kept only if its text was really on the screen. Every flow starts in a fresh session.

**This changes data in your app** (it can create orders and records), so run it only against a test environment. It never logs out, never types into password fields and does not click buttons that delete or unsubscribe; this is recognised by the button's name, so do not rely on it to protect real data.

Flows start from every page the crawl found, in turns, so a large app is covered area by area. `--flows` sets the most flows to write (1 to 100, default 5); a flow is about 8 LLM calls. In the UI, **Stop and keep what was found** ends a long run early and drafts the flows verified so far. It takes a few minutes and uses one LLM call for every action; when the provider's rate limit is reached, Q-Ace waits and retries. The tests are tagged `@flow` and replace the per-page suggestions of `--llm`. Review them before you trust them: a flow describes what the app does now, which is not necessarily what it should do.

### Testing techniques

In **From specification**, and in **Discover** when the LLM is used, you can choose how the tests are designed (CLI: `--techniques positive-negative,boundary` or `--techniques all`, for `from-spec` and `discover`). With none chosen, the LLM decides.

| Technique | What it asks for | Tag |
| --- | --- | --- |
| Positive / Negative | the successful path, and invalid or missing input | `@positive`, `@negative` |
| Boundary Value | on a limit, just inside and just outside it | `@boundary` |
| Equivalence Partitioning | one representative of each class of input | `@equivalence` |
| Edge Cases | empty states, special characters, very long text, doing something twice | `@edge` |
| Decision Table | combinations of conditions that together decide the outcome | `@decision-table` |
| State Transition | moves between states, including ones that must be impossible | `@state-transition` |
| Pair-wise | every pair of choices at least once (the LLM's best effort, not a guaranteed complete set) | `@pairwise` |
| Use Case | complete user journeys with alternative paths | `@use-case` |
| Error Guessing | typical mistakes: empty submit, double click, going back, extra spaces | `@error-guessing` |
| Basic Security | harmless markup or SQL-like input, pages that need a login (not a security scan) | `@security` |
| Smoke | a few short tests of the most important functions | `@smoke` |

You can also write **your own instructions** in the free text field (CLI: `--instructions "focus on the checkout"`), alone or with techniques. Tests that come from them are tagged `@custom`. The text is sent to the LLM (secret values are masked), up to 1000 characters.

Run one kind with `q-ace run --grep "@boundary"`. A technique only gets tests where it applies: a requirement with no limit has no boundary tests. A specification says what *should* happen, so its tests can find bugs. Discover only sees what the app *does*: if the app wrongly accepts a value, the test records that as expected, so check the expected results.



### Commands

| Command | Purpose |
| --- | --- |
| `q-ace init` | create a project (`--browsers`, `--agent`, `--ci`) |
| `q-ace validate [paths]` | validate YAML against the schema |
| `q-ace estimate [paths]` | estimate token cost before compiling |
| `q-ace compile [paths]` | YAML to Playwright code (`--force`, `--only`, `--headed`, `--frozen`) |
| `q-ace run [playwright args]` | run the tests (`--heal` with off, suggest or apply) |
| `q-ace heal` | heal locators and flows (`--apply`, `--from`, `--rounds`) |
| `q-ace ci` | frozen check, run, optional heal (`--heal`, `--skip-frozen`) |
| `q-ace analyze` | root cause analysis (`--lang`, `--runs`, `--no-llm`, `--json`) |
| `q-ace usage` | token usage and savings |
| `q-ace import <file>` | test-case tables to YAML (`--out`, `--name`, `--map`, `--dry-run`, `--force`) |
| `q-ace from-spec <file>` | specification to a suite (`--list`, `--only`, `--tests-per-requirement`, `--base-url`, `--out`, `--name`, `--dry-run`, `--force`) |
| `q-ace from-openapi <file\|url>` | API tests from OpenAPI / Swagger (`--list`, `--tag`, `--path`, `--only`, `--include-writes`, `--base-url`, `--out`, `--name`, `--dry-run`, `--force`) |
| `q-ace discover [url]` | crawl and draft a suite (`--max-pages`, `--depth`, `--menus`, `--explore`, `--flows`, `--login`, `--user-var`, `--password-var`, `--storage-state`, `--llm`, `--tests-per-page`, `--out`, `--name`, `--dry-run`, `--force`, `--headed`) |
| `q-ace ui` | management UI (`--port`, `--no-open`) |
| `q-ace mcp` | MCP server for your own agent (`--headed`) |

The command is always `q-ace`. `q-ace record-har` is listed but not implemented yet.

### Project files

| Path | Content | In git |
| --- | --- | --- |
| `suites/*.yaml` | your test cases, the source of truth | yes |
| `tests/generated/*.spec.ts` | generated Playwright code | yes |
| `tests/generated/pages/` | page classes, with `codeStyle: pom` | yes |
| `q-ace.lock.json` | compile cache and fallback locators | yes |
| `data/`, `data/generated/` | data files and generated negative data | yes |
| `q-ace.config.json` | settings | yes |
| `.env` | API keys and secrets | never |
| `.q-ace/` | run history (with the reports and traces of recent runs), usage log, heal and CI reports, record of generated files | no |

### Troubleshooting

| Symptom | What to do |
| --- | --- |
| `The app at ... is not available` | start the application under test (or fix the suite's `baseURL`), then run the command again |
| `No API key for provider` | add the key to `.env`, or set another `Q_ACE_PROVIDER` in `.env` |
| `Claude Code was not found` | install Claude Code, or set `Q_ACE_CLAUDE_PATH` to the full path of the executable |
| `Claude Code: Not logged in` | run `claude` in a terminal and log in |
| `openai-compatible needs Q_ACE_BASE_URL` | set `Q_ACE_BASE_URL` and `Q_ACE_MODEL` in `.env` |
| `"llm" is no longer read` | move the settings from `q-ace.config.json` to `.env`, as the message shows |
| Compile fails on an expected result | check the app first: Q-Ace never weakens an assertion, so this may be a real bug |
| `compile --frozen` or `q-ace ci` says out of date | run `q-ace compile` and commit the results; hand-edited specs and edited data files also trigger it |
| A step resolves to the wrong element | write the visible name in quotes, or make the step more specific, then compile with `--force --only <id>` |
| A test is skipped while compiling | it uses data or mocks that could not be resolved; read the message printed for it |
| A test fails after an app change | run `q-ace heal`, review the report, then `--apply`; assertion failures are never healed |
| Experimental SQLite warning | expected on Node 22 when history is used; it does not affect results |
| `q-ace ui` fails because the port is in use | start it with `--port <number>` |
| UI says another job is running | wait for the current run, compile or heal to finish |
