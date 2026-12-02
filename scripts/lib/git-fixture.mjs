import { execFileSync } from 'node:child_process';

let repoVariables;

// Use for Git commands and their ancestors when the target is a test fixture.
// Git's repository-local list omits the numbered config entries and the
// namespace, quarantine and attribute tree overrides.
export function gitFixtureEnv() {
  repoVariables ??= new Set([...execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).trim().split(/\s+/), 'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH', 'GIT_ATTR_SOURCE']);
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    const key = process.platform === 'win32' ? name.toUpperCase() : name;
    if (repoVariables.has(key) || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) delete env[name];
  }
  return env;
}
