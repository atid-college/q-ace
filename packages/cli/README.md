# Q-Ace

Write test cases the way a Software Test Design document does, in YAML (English or Hebrew). An LLM compiles them **once** into plain [Playwright](https://playwright.dev) code. After that, tests run as ordinary Playwright: no LLM, no API key, and the usual HTML Report and Trace Viewer.

```yaml
suite: Login
tests:
  - id: TC-001
    title: Valid login
    steps:
      - Navigate to the login page
      - Enter "user@example.com" in the email field
      - step: Click "Login"
        expect: The user name is displayed
```

## Quick start

Requires Node 22.13 or newer. Run this inside your project folder (`q-ace init` writes files into the current folder).

```
npm i -D @q-ace-dev/cli @playwright/test
npx playwright install chromium
npx q-ace init
```

Copy `.env.example` to `.env`, set `Q_ACE_PROVIDER` and its key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY`; `claude-code` uses your Claude subscription and needs no key). To compile with your own coding agent instead, without an API key, use `npx q-ace init --agent claude` (also `codex`, `copilot`, `cursor`).

```
npx q-ace validate   # check the YAML against the schema
npx q-ace estimate   # what would compile cost?
npx q-ace compile    # YAML -> tests/generated/*.spec.ts
npx q-ace run        # plain Playwright; no LLM, no key
```

## Commands

| Command | What it does |
|---|---|
| `init` | set up a project (`--agent`, `--ci`) |
| `validate`, `estimate`, `compile`, `run` | the main flow |
| `ui` | management UI on localhost, in English and Hebrew |
| `heal` | repair broken locators after a run; assertions are never changed |
| `ci` | CI mode: frozen check, run, optional healing |
| `analyze` | failure clusters, flaky tests and trends |
| `usage` | tokens used and saved |
| `discover` | read-only crawl that drafts a suite |
| `from-spec`, `from-openapi`, `import` | create suites from a specification, an OpenAPI file or existing test cases |
| `mcp` | MCP server for your coding agent |

`npx q-ace <command> --help` lists the options. The full user manual is on the Docs page of `npx q-ace ui`.

## License

MIT
