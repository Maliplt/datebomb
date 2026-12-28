import fs from 'node:fs';
import path from 'node:path';

/** A weekly GitHub workflow for this folder. Printed, never written. */
export function workflow(cwd, command) {
  const has = (f) => fs.existsSync(path.join(cwd, f));
  const node = has('package.json');
  const python = !node && ['pyproject.toml', 'setup.py', 'requirements.txt', 'setup.cfg'].some(has);
  const manager = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('package-lock.json') ? 'npm-ci' : 'npm';
  const test = command || (node ? { pnpm: 'pnpm test', yarn: 'yarn test' }[manager] || 'npm test' : python ? 'python -m pytest' : 'npm test');
  const steps = [];
  if (manager === 'pnpm' && node) {
    steps.push('- uses: pnpm/action-setup@v4');
    // Without "packageManager" in package.json the action stops and asks for a version.
    if (!/"(packageManager|devEngines)"/.test(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'))) steps.push('  with:', '    version: latest');
  }
  steps.push('- uses: actions/setup-node@v4', '  with:', '    node-version: 22');
  if (node) steps.push(`- run: ${{ pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --immutable || yarn install --frozen-lockfile', 'npm-ci': 'npm ci', npm: 'npm install' }[manager]}`);
  if (python) {
    steps.push('- uses: actions/setup-python@v5', '  with:', "    python-version: '3.13'");
    steps.push(has('requirements.txt') ? '- run: pip install -r requirements.txt' : '- run: pip install -e . pytest  # change this if your project installs differently');
  }
  return `# Once a week, run the tests 14, 30 and 90 days ahead.
# If one is going to break, open an issue before the day comes.
name: datebomb
on:
  schedule:
    - cron: '17 6 * * 1'
  workflow_dispatch:
permissions:
  contents: read
  issues: write
jobs:
  datebomb:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
${steps.map((s) => `      ${s}`).join('\n')}
      - name: Look ahead
        id: look
        shell: bash
        run: |
          code=0
          npx --yes datebomb@0 --days 14,30,90 --github ${test} > report.txt || code=$?
          cat report.txt
          # 0 is fine, 1 is a time bomb, anything else is a broken run
          if [ "$code" -gt 1 ]; then exit "$code"; fi
          echo "code=$code" >> "$GITHUB_OUTPUT"
      - name: Open or update the issue
        if: steps.look.outputs.code == '1'
        shell: bash
        env:
          GH_TOKEN: \${{ github.token }}
          GH_REPO: \${{ github.repository }}
          TITLE: Tests are about to break on a date
        run: |
          { echo '~~~text'; grep -v '^::' report.txt; echo '~~~'; } > body.md
          number=$(gh issue list --state open --limit 200 --json number,title --jq "map(select(.title == env.TITLE)) | .[0].number // empty")
          if [ -n "$number" ]; then
            gh issue edit "$number" --body-file body.md
          else
            gh issue create --title "$TITLE" --body-file body.md
          fi
`;
}
