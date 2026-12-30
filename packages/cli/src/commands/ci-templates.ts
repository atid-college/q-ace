import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export const CI_TARGETS = ['github', 'gitlab', 'jenkins', 'azure', 'docker'] as const;
export type CiTarget = (typeof CI_TARGETS)[number];

/** Used only when no installed @playwright/test can be found. */
const DEFAULT_VERSION = '1.65.2';

/** The image tag matching the project's installed @playwright/test (else the one installed next to the CLI). */
function playwrightTag(cwd: string): string {
  for (const from of [join(cwd, 'noop.js'), import.meta.url]) {
    try {
      const file = createRequire(from).resolve('@playwright/test/package.json');
      return `v${(JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version}-noble`;
    } catch {
      /* not installed there */
    }
  }
  return `v${DEFAULT_VERSION}-noble`;
}

/** Stands for the image tag in the templates; replaced when a file is written. */
const PW = '__PLAYWRIGHT_TAG__';

const GITHUB = `name: Q-Ace tests
on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  test:
    runs-on: ubuntu-latest
    container: mcr.microsoft.com/playwright:${PW}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      # Frozen check + tests (no LLM, no API key needed). Reports: playwright-report/, .q-ace/ci/
      - run: npx q-ace ci
        env:
          BASE_URL: \${{ vars.BASE_URL }}
          PASSWORD: \${{ secrets.PASSWORD }}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: q-ace-reports
          path: |
            playwright-report
            .q-ace/ci
            .q-ace/heal
      - name: Comment the summary on the pull request
        if: always() && github.event_name == 'pull_request'
        run: gh pr comment "\${{ github.event.pull_request.number }}" --body-file .q-ace/ci/summary.md
        env:
          GH_TOKEN: \${{ github.token }}
`;

const GITHUB_HEAL = `name: Q-Ace heal
# Heals broken locators (never assertions) and opens a pull request with the fix.
# Needs an LLM key only when stored fallback locators are not enough.
on:
  workflow_dispatch:
  schedule:
    - cron: '0 5 * * 1-5'

permissions:
  contents: write
  pull-requests: write

jobs:
  heal:
    runs-on: ubuntu-latest
    container: mcr.microsoft.com/playwright:${PW}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: npx q-ace ci --heal apply
        env:
          BASE_URL: \${{ vars.BASE_URL }}
          PASSWORD: \${{ secrets.PASSWORD }}
          Q_ACE_PROVIDER: anthropic
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
      - uses: peter-evans/create-pull-request@v7
        with:
          branch: q-ace/heal
          title: 'Q-Ace: healed tests'
          commit-message: 'Q-Ace: heal locators'
          body-path: .q-ace/ci/pr-body.md
          add-paths: |
            q-ace.lock.json
            tests/generated/**
`;

const GITLAB = `# Q-Ace tests: frozen check + Playwright run, no LLM needed.
test:
  image: mcr.microsoft.com/playwright:${PW}
  script:
    - npm ci
    - npx q-ace ci
  artifacts:
    when: always
    paths: [playwright-report/, .q-ace/ci/, .q-ace/heal/]
    reports:
      junit: .q-ace/ci/results.xml
`;

const JENKINS = `// Q-Ace tests: frozen check + Playwright run, no LLM needed.
pipeline {
  agent { docker { image 'mcr.microsoft.com/playwright:${PW}' } }
  stages {
    stage('Install') { steps { sh 'npm ci' } }
    stage('Test') { steps { sh 'npx q-ace ci' } }
  }
  post {
    always {
      junit '.q-ace/ci/results.xml'
      archiveArtifacts artifacts: 'playwright-report/**, .q-ace/ci/**, .q-ace/heal/**', allowEmptyArchive: true
    }
  }
}
`;

const AZURE = `# Q-Ace tests: frozen check + Playwright run, no LLM needed.
trigger: [main]
pool: { vmImage: ubuntu-latest }
container: mcr.microsoft.com/playwright:${PW}
steps:
  - task: NodeTool@0
    inputs: { versionSpec: '22.x' }
  - script: npm ci
    displayName: Install
  - script: npx q-ace ci
    displayName: Q-Ace tests
  - task: PublishTestResults@2
    condition: always()
    inputs: { testResultsFormat: JUnit, testResultsFiles: '.q-ace/ci/results.xml' }
  - task: PublishPipelineArtifact@1
    condition: always()
    inputs: { targetPath: playwright-report, artifact: playwright-report }
`;

const DOCKERFILE = `# Runs the compiled tests with no LLM: docker build -t my-tests . && docker run --rm -e BASE_URL=... my-tests
FROM mcr.microsoft.com/playwright:${PW}
WORKDIR /work
COPY package*.json ./
RUN npm ci
COPY . .
CMD ["npx", "q-ace", "ci"]
`;

const FILES: Record<CiTarget, Record<string, string>> = {
  github: { '.github/workflows/q-ace.yml': GITHUB, '.github/workflows/q-ace-heal.yml': GITHUB_HEAL },
  gitlab: { '.gitlab-ci.yml': GITLAB },
  jenkins: { Jenkinsfile: JENKINS },
  azure: { 'azure-pipelines.yml': AZURE },
  docker: { Dockerfile: DOCKERFILE, '.dockerignore': 'node_modules\n.q-ace\nplaywright-report\ntest-results\n.env\n' },
};

/** Writes the CI template files for one target; existing files are kept. */
export function installCi(cwd: string, target: CiTarget): { created: string[]; kept: string[] } {
  const out = { created: [] as string[], kept: [] as string[] };
  const tag = playwrightTag(cwd);
  for (const [rel, content] of Object.entries(FILES[target])) {
    const path = join(cwd, rel);
    if (existsSync(path)) {
      out.kept.push(rel);
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content.replaceAll(PW, tag), 'utf8');
    out.created.push(rel);
  }
  return out;
}
