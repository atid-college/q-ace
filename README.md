# Q-Ace

Write test cases the way a Software Test Design document does, in YAML (English or Hebrew). An LLM compiles them **once** into plain Playwright code. After that, tests run as ordinary Playwright: no LLM, no API key, and the usual HTML Report and Trace Viewer.

> Status: the roadmap through 1.x is implemented: `init`, `validate`, `compile`, `run`, `estimate`, `usage`, `mcp`, `heal` (including opt-in in-run healing), `ci`, `analyze`, `ui`, `import`, `discover`, `from-spec` and `from-openapi`, plus API steps, data-driven tests with fake data, and mocks. Not built yet: `q-ace record-har`, HAR and OpenAPI mocks, `@q-ace-keep` regions, model routing and `--budget`. The CI templates and the Xray, TestRail, Qase and `.xlsx` importers were written from documentation and not tested against real systems.

## Documentation

- User manual: [English](docs/user-manual.en.md) | [עברית](docs/user-manual.he.md)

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

## Develop

Requires Node 22.13 or newer.

```
npm install
npm test                  # build + unit tests
npm run validate:examples # validate examples/**/*.yaml with the CLI
npm run schema -w @q-ace-dev/core   # regenerate packages/core/schemas/suite.schema.json
```

### Releasing

```
npm run set-version -- patch    # or minor, major, 1.2.3: updates every package and the lock file
npm test
npm run publish:npm -- --dry-run   # clean build, tests, and what would be published
npm run publish:npm             # publishes all packages, dependencies first (npm login first)
```

A published version cannot be overwritten, so every release needs a new number. If publishing stops half way, run it again: published packages are skipped.

| Package | Purpose |
|---|---|
| `create-q-ace` | `npm create q-ace@latest`: the setup wizard (also behind `setup.bat` / `setup.sh`) and the demo shop (`demo/`) |
| `@q-ace-dev/cli` (packages/cli) | the `q-ace` command; `@q-ace-dev/cli/runtime` is what generated tests import |
| `@q-ace-dev/core` | YAML schema, step hashing, lock file, LLM types |
| `@q-ace-dev/mcp` | MCP server for your own coding agent (`q-ace mcp`) |
| `@q-ace-dev/reporter` | Playwright reporter writing run history |
| `@q-ace-dev/ui` | Management UI: Hono server and a plain HTML/JS client (`q-ace ui`) |

## License

MIT

## Quick start (inside a project)

```
npm create q-ace@latest     # setup wizard in the browser: installs everything into a project folder
```

From a clone of this repository, double-click `setup.bat` (macOS / Linux: `sh setup.sh`) to set up a project with the packages built here. `npm run release` writes `release/q-ace-installer`, the same setup for people without the repository.

Or by hand:

```
npm i -D @q-ace-dev/cli @playwright/test
npx playwright install chromium
npx q-ace init
cp .env.example .env        # set Q_ACE_PROVIDER and its API key (claude-code needs no key)
npx q-ace validate          # check the YAML against the schema
npx q-ace estimate          # what would compile cost?
npx q-ace compile           # YAML -> tests/generated/*.spec.ts (only new/changed steps use the LLM)
npx q-ace run               # plain Playwright; no LLM, no key
npx q-ace usage             # tokens used and saved
npx q-ace discover https://your-app.example   # read-only crawl -> draft suites/discovered.yaml to review (--menus also opens menus and tabs)
npx q-ace from-spec spec.md # specification (.md/.txt/.docx/.pdf) -> draft suite, tests tagged by requirement (--list shows the split, no LLM)
npx q-ace from-openapi openapi.json # OpenAPI / Swagger -> API tests, no LLM; GET only unless --include-writes (--list previews)
npx q-ace import cases.xlsx  # CSV / Excel / Xray CSV / TestRail XML / Qase JSON / Xray JSON test cases -> YAML suite, no LLM
npx q-ace ui                # management UI on localhost: suites, runs, healing, insights, token usage (English/Hebrew)
npx q-ace heal              # heal broken locators after a run (add --apply to write the fix)
npx q-ace analyze           # failure clusters, flaky tests and trends from the run history (no LLM needed)
npx q-ace ci                # CI mode: frozen check, run, optional healing (--heal off|suggest|apply)
npx q-ace init --agent claude   # compile with your own coding agent through MCP, no API key (also codex, copilot, cursor)
npx q-ace init --ci github      # CI templates (also gitlab, jenkins, azure, docker)
```

## In-run healing (optional)

Set `"inRunHeal": true` in `q-ace.config.json` and run `q-ace compile` (no LLM calls). The generated tests then try a step's stored fallback locators during the run when the primary locator does not match, so a renamed button no longer fails the run. The test passes, is marked "healed" (history, `q-ace analyze`, the UI, the CI summary), and the proposal is saved in `.q-ace/heal/inrun.json` for review: `q-ace heal --apply`, `q-ace ci --heal apply` or the UI's Healing screen. Assertions are never healed, and no LLM is used during a run by default.

Optionally an LLM can look for the element when no stored locator works: `"llmHeal": { "enabled": true }` (or the UI's Settings), then compile; `q-ace run --llm-heal` / `--no-llm-heal` for one run. It is off in CI unless `inCI` is set, `onHeal: "fail"` fails such a test until the fix is approved, and `maxPerRun` limits the calls (default 5). See the user manual.

## POM-lite code style (optional)

Generated code is flat by default (`"codeStyle": "standard"`). To get one small page class per page, change it in `q-ace.config.json` and run `q-ace compile`:

```json
{ "codeStyle": "pom" }
```

Locators move to `tests/generated/pages/` (grouped by URL path), while actions and assertions stay in the specs:

```ts
export class LoginPage {
  constructor(private readonly page: Page) {}

  emailInput = () => this.page.getByRole('textbox', { name: 'Email' });
}
```

A runnable example is in [`examples/pom`](examples/pom).

No LLM is needed to switch. For steps compiled by an older version, `compile` replays them once in the browser to learn which page each element is on, so the application must be running.

## API steps

A step can be an HTTP call, checked and chained with the UI steps of the same test (shared cookies and baseURL):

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

No LLM is involved. `q-ace compile` runs each API step once to verify it, so the system must be up. Wrong responses fail as assertions and are never healed.
