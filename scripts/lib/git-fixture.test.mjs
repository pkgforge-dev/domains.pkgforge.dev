import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cases = [
  ['../check-hooks.test.mjs', '^before the first git add'],
  ['../gate.test.mjs', '^a run whose every step passes'],
  ['./gated.test.mjs', '^the tree names the working files'],
];

for (const [file, pattern] of cases) {
  test(`${file} keeps its fixture separate from an inherited Git repository`, (t) => {
    const parent = mkdtempSync(join(tmpdir(), 'domains-git-parent-'));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    // Bootstrap independently of the helper being tested. The only Git paths
    // passed to the fixture must point into this newly created disposable repo.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
    delete env.NODE_TEST_CONTEXT;
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: parent, env });
    const gitDir = join(parent, '.git');
    const index = join(parent, 'parent-index');
    writeFileSync(join(parent, 'parent.txt'), 'parent\n');
    execFileSync('git', ['add', '--', 'parent.txt'], { cwd: parent, env: { ...env, GIT_INDEX_FILE: index } });
    const config = readFileSync(join(gitDir, 'config'));
    const indexBytes = readFileSync(index);
    const head = readFileSync(join(gitDir, 'HEAD'));

    const filePath = fileURLToPath(new URL(file, import.meta.url));
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern', pattern, filePath], {
      cwd: parent,
      encoding: 'utf8',
      env: { ...env, GIT_DIR: gitDir, GIT_INDEX_FILE: index },
    });

    assert.deepEqual(readFileSync(join(gitDir, 'config')), config, 'fixture changed the parent config');
    assert.deepEqual(readFileSync(index), indexBytes, 'fixture changed the parent index');
    assert.deepEqual(readFileSync(join(gitDir, 'HEAD')), head, 'fixture changed the parent HEAD');
    assert.equal(existsSync(join(gitDir, 'index')), false, 'fixture created a new index in the parent');
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /^# pass 1$/m, 'the selected test ran and passed');
  });
}
