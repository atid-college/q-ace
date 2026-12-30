# Q-Ace

**Write test cases the way a test design document does. Get plain Playwright code.**

[![CI](https://github.com/atid-college/q-ace/actions/workflows/ci.yml/badge.svg)](https://github.com/atid-college/q-ace/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40q-ace-dev%2Fcli)](https://www.npmjs.com/package/@q-ace-dev/cli)
![license](https://img.shields.io/badge/license-MIT-blue)

You write tests in YAML, in English or Hebrew. An LLM compiles them **once** into ordinary Playwright tests. From then on they run with no LLM and no API key, with the usual HTML Report and Trace Viewer.

![A test suite open in the Q-Ace UI](docs/images/suite.png)

## Quick start

Requires Node 22.13 or newer.

```
npm create q-ace@latest
```

A setup wizard opens in the browser and prepares a project folder: Q-Ace, Playwright, a browser and, if you like, a small demo shop with ready-made tests. The examples of the demo shop compile without an API key.

## How it works

**1. Describe the test.**

```yaml
suite: Demo shop
baseURL: http://127.0.0.1:4817

tests:
  - id: SHOP-001
    title: Add a product to the cart
    priority: high
    steps:
      - use: login
      - step: Click "Add Coffee"
        expect: The text "Coffee was added to your cart" is displayed
```

**2. Compile it once** (`q-ace compile`). Q-Ace performs each step in a real browser, records the locator that worked and writes readable Playwright code:

```ts
await test.step('Click "Add Coffee"', async () => {
  await page.getByRole('link', { name: 'Add Coffee', exact: true }).click();
  await expect(page.getByText('Coffee was added to your cart').filter({ visible: true }).first()).toBeVisible();
});
```

**3. Run it** (`q-ace run`) as often as you like. It is plain Playwright.

A lock file remembers every compiled step, so only new or changed steps are compiled again. YAML is the source of truth and the code is a build artifact you can read, review and commit.

## The management UI

`q-ace ui` opens a local UI (English and Hebrew, light and dark) to write suites, compile, run, review healing proposals and follow results.

| The generated code | Running tests |
|---|---|
| ![Generated Playwright code](docs/images/code.png) | ![A finished run](docs/images/runs.png) |

| Self-healing, with your approval | Insights: flaky tests and trends |
|---|---|
| ![Healing proposals](docs/images/healing.png) | ![Flaky tests and pass-rate trend](docs/images/insights.png) |

![The UI in Hebrew, right to left, dark mode](docs/images/hebrew.png)

## Features

**Writing tests**

- YAML suites with tags, priorities, reusable flows and data rows, including generated fake data
- UI steps and API steps in the same test, sharing cookies and saved values
- Network mocks
- Drafts from what you already have: a specification document (`from-spec`), an OpenAPI file (`from-openapi`), existing test cases from CSV, Excel, Xray, TestRail or Qase (`import`), or a read-only crawl of a running app (`discover`)

**Running and maintaining**

- Self-healing of broken locators, after a run or during it. Assertions are never changed, so a real bug still fails
- Failure clusters, flaky tests and trends from the run history
- CI mode with a check that the committed code matches the YAML, and templates for GitHub Actions, GitLab, Jenkins, Azure Pipelines and Docker
- Optional page classes (`"codeStyle": "pom"`), see [examples/pom](examples/pom)
- Token accounting: estimate the cost before compiling, see the usage after

**Choosing the LLM** (needed only to compile)

- An API key: Gemini, Anthropic, OpenAI, OpenRouter or any OpenAI-compatible server, including local Ollama and LM Studio
- A subscription you already have: Claude Code, Codex, GitHub Copilot or Kiro
- Your own coding agent, through the built-in MCP server (`q-ace mcp`)

Secret values such as `${PASSWORD}` are sent to an LLM only as placeholders, never as values.

## Adding Q-Ace to an existing project

```
npm i -D @q-ace-dev/cli @playwright/test
npx playwright install chromium
npx q-ace init
cp .env.example .env    # choose a provider and add its key
npx q-ace compile
npx q-ace run
```

## Commands

| Command | What it does |
|---|---|
| `q-ace init` | create the config and an example suite (`--agent`, `--ci`) |
| `q-ace validate` | check the YAML against the schema |
| `q-ace estimate` / `usage` | what compiling would cost / what was used |
| `q-ace compile` | YAML to `tests/generated/*.spec.ts` |
| `q-ace run` | run the tests |
| `q-ace heal` | propose fixes for broken locators (`--apply` writes them) |
| `q-ace ci` | frozen check, run and optional healing |
| `q-ace analyze` | failure clusters, flaky tests and trends (no LLM needed) |
| `q-ace ui` | the management UI |
| `q-ace mcp` | MCP server for a coding agent |
| `q-ace discover` / `from-spec` / `from-openapi` / `import` | draft suites |

## Documentation

User manual: [English](docs/user-manual.en.md) | [עברית](docs/user-manual.he.md). It is also built into the UI.

## Status

Young project: version 0.1.x. The GitHub Actions template has been tried on GitHub; the other CI templates and the Xray, TestRail, Qase and `.xlsx` importers were written from documentation and have not been tested against real systems. Problems and ideas are welcome in [Issues](https://github.com/atid-college/q-ace/issues).

## Developing Q-Ace

```
npm install
npm test                  # build + tests (needs: npx playwright install chromium)
npm run build             # also bundles the UI client
npm run validate:examples
```

| Package | Purpose |
|---|---|
| `create-q-ace` | the setup wizard (also behind `setup.bat` / `setup.sh`) and the demo shop |
| `@q-ace-dev/cli` | the `q-ace` command; `@q-ace-dev/cli/runtime` is what generated tests import |
| `@q-ace-dev/core` | YAML schema, compiler, lock file, LLM providers, healing |
| `@q-ace-dev/mcp` | MCP server |
| `@q-ace-dev/reporter` | Playwright reporter that writes the run history |
| `@q-ace-dev/ui` | the management UI: Hono server and a plain HTML/JS client |

Releasing: `npm run set-version -- patch`, then `npm run publish:npm -- --dry-run` and `npm run publish:npm`.

## License

[MIT](LICENSE)

Built with ❤️ by [ATID College](https://atidcollege.co.il/)
