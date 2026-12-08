import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';

const github = join(resolve(import.meta.dirname, '..'), '.github');
const lines = async (file: string) => (await readFile(join(github, file), 'utf8')).split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));

// merge-when-green.yml holds pull requests that touch .github/high-risk-paths (bash globs), and the
// ruleset on main requires a code owner's approval for .github/CODEOWNERS. Both must name the same
// paths, or one gate silently covers less than the other.
test('CODEOWNERS covers exactly the paths in high-risk-paths, owned by @psbots', async () => {
  const owners = (await lines('CODEOWNERS')).map(line => line.split(/\s+/));
  for (const [path, ...who] of owners) assert.deepEqual(who, ['@psbots'], path);
  // CODEOWNERS anchors paths with a leading / and marks directories with a trailing /.
  const owned = owners.map(([path]) => path!.replace(/^\//, '').replace(/\/$/, '/*'));
  assert.deepEqual(owned.sort(), (await lines('high-risk-paths')).sort());
});
