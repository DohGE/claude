'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { splitFixups, stageAll, referenceName } = require('./split-fixups.cjs');

const run = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// A base commit on main, then two parts committed the way step 4 commits them, on stacked branches.
function splitRepo(t, part2A) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'split-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  run(root, ['init', '-q', '-b', 'main']);
  run(root, ['config', 'user.email', 'test@test.local']);
  run(root, ['config', 'user.name', 'Test']);
  run(root, ['config', 'commit.gpgsign', 'false']);
  run(root, ['config', 'core.autocrlf', 'false']);
  const write = (name, text) => fs.writeFileSync(path.join(root, name), text);
  write('shared.txt', 'base 1\nbase 2\n');
  run(root, ['add', '-A']);
  run(root, ['commit', '-q', '-m', 'init']);
  run(root, ['checkout', '-q', '-b', 'feature/x-part-1']);
  write('a.txt', 'a1\na2\na3\n');
  write('shared.txt', 'base 1\nbase 2\npart 1\n');
  run(root, ['add', '-A']);
  run(root, ['commit', '-q', '-m', 'feat: x (part 1/2)']);
  run(root, ['checkout', '-q', '-b', 'feature/x-part-2']);
  write('b.txt', 'b1\nb2\n');
  if (part2A) write('a.txt', part2A);
  write('shared.txt', 'base 1\nbase 2\npart 1\npart 2\n');
  run(root, ['add', '-A']);
  run(root, ['commit', '-q', '-m', 'feat: x (part 2/2)']);
  return { root, write };
}

const show = (root, ref, file) => run(root, ['show', `${ref}:${file}`]);
const opts = root => ({ root, base: 'main', branch: 'feature/x', parts: 2 });

test('each staged fix lands in the part whose lines it touches, and every part branch follows', (t) => {
  const { root, write } = splitRepo(t);
  write('a.txt', 'a1\nA2 fixed\na3\n');                       // part 1's line
  write('b.txt', 'B1 fixed\nb2\n');                           // part 2's line
  write('shared.txt', 'base 1\nbase 2\npart 1 fixed\npart 2 fixed\n');  // one line of each
  write('c.txt', 'new\n');                                    // a file no part had: the last part
  run(root, ['add', '-A']);
  const out = splitFixups(opts(root));
  assert.match(out, /^FIXUPS_APPLIED /);
  assert.deepStrictEqual(JSON.parse(out.slice('FIXUPS_APPLIED '.length)), { 1: 2, 2: 3 });
  assert.strictEqual(run(root, ['status', '--porcelain']), '', 'nothing left staged');
  assert.deepStrictEqual(run(root, ['log', '--format=%s', 'main..HEAD']).trim().split('\n'),
    ['feat: x (part 2/2)', 'feat: x (part 1/2)'], 'the fixes are squashed into the parts');
  assert.strictEqual(show(root, 'feature/x-part-1', 'a.txt'), 'a1\nA2 fixed\na3\n');
  assert.strictEqual(show(root, 'feature/x-part-1', 'shared.txt'), 'base 1\nbase 2\npart 1 fixed\n');
  assert.throws(() => show(root, 'feature/x-part-1', 'c.txt'));
  assert.strictEqual(show(root, 'feature/x-part-2', 'b.txt'), 'B1 fixed\nb2\n');
  assert.strictEqual(show(root, 'feature/x-part-2', 'shared.txt'), 'base 1\nbase 2\npart 1 fixed\npart 2 fixed\n');
  assert.strictEqual(show(root, 'feature/x-part-2', 'c.txt'), 'new\n');
  assert.strictEqual(run(root, ['rev-parse', 'feature/x-part-1']).trim(),
    run(root, ['rev-parse', 'feature/x-part-2^']).trim(), 'part 2 still starts from part 1');
});

test('an inserted line belongs to the part of the line above it', (t) => {
  const { root, write } = splitRepo(t);
  write('a.txt', 'a1\na2\ninserted\na3\n');
  run(root, ['add', '-A']);
  assert.strictEqual(splitFixups(opts(root)), 'FIXUPS_APPLIED {"1":1}');
  assert.strictEqual(show(root, 'feature/x-part-1', 'a.txt'), 'a1\na2\ninserted\na3\n');
});

test('nothing staged changes nothing', (t) => {
  const { root } = splitRepo(t);
  const head = run(root, ['rev-parse', 'HEAD']);
  assert.strictEqual(splitFixups(opts(root)), 'NOTHING_STAGED');
  assert.strictEqual(run(root, ['rev-parse', 'HEAD']), head);
});

test('a missing part commit keeps the fixes staged and says why', (t) => {
  const { root, write } = splitRepo(t);
  write('a.txt', 'a1\nA2\na3\n');
  run(root, ['add', '-A']);
  const head = run(root, ['rev-parse', 'HEAD']);
  assert.match(splitFixups({ ...opts(root), parts: 3 }), /^FIXUPS_KEPT no branch feature\/x-part-3/);
  assert.strictEqual(run(root, ['rev-parse', 'HEAD']), head);
  assert.strictEqual(run(root, ['diff', '--cached', '--name-only']).trim(), 'a.txt');
});

test('a fix finds its line in an earlier part even when a later part moved it', (t) => {
  const { root, write } = splitRepo(t, 'top 1\ntop 2\na1\na2\na3\n');
  write('a.txt', 'top 1\ntop 2 fixed\na1\nA2 fixed\na3\n');
  run(root, ['add', '-A']);
  assert.strictEqual(splitFixups(opts(root)), 'FIXUPS_APPLIED {"1":1,"2":1}');
  assert.strictEqual(show(root, 'feature/x-part-1', 'a.txt'), 'a1\nA2 fixed\na3\n');
  assert.strictEqual(show(root, 'feature/x-part-2', 'a.txt'), 'top 1\ntop 2 fixed\na1\nA2 fixed\na3\n');
});

test('stage-all hands a staged review the whole feature, and the split puts its fixes back in the parts', (t) => {
  const { root, write } = splitRepo(t);
  assert.strictEqual(stageAll(opts(root)), 'STAGED_ALL 3');
  assert.deepStrictEqual(run(root, ['diff', '--cached', '--name-only']).trim().split('\n'),
    ['a.txt', 'b.txt', 'shared.txt'], 'what `doh:codeReview staged` sees');
  assert.strictEqual(run(root, ['rev-parse', 'feature/x-part-2^']).trim(),
    run(root, ['rev-parse', 'feature/x-part-1']).trim(), 'no branch moved');
  assert.strictEqual(stageAll(opts(root)), 'STAGED_ALL 3', 'a second call changes nothing');
  write('a.txt', 'a1\nA2 fixed\na3\n');
  write('b.txt', 'b1\nB2 fixed\n');
  assert.strictEqual(splitFixups(opts(root)), 'FIXUPS_APPLIED {"1":1,"2":1}');
  assert.strictEqual(run(root, ['symbolic-ref', 'HEAD']).trim(), 'refs/heads/feature/x-part-2');
  assert.strictEqual(run(root, ['status', '--porcelain']), '');
  assert.deepStrictEqual(run(root, ['log', '--format=%s', 'main..HEAD']).trim().split('\n'),
    ['feat: x (part 2/2)', 'feat: x (part 1/2)'], 'amended, no commit of its own');
  assert.strictEqual(show(root, 'feature/x-part-1', 'a.txt'), 'a1\nA2 fixed\na3\n');
  assert.throws(() => show(root, 'feature/x-part-1', 'b.txt'), 'part 2s file stays out of part 1');
  assert.strictEqual(show(root, 'feature/x-part-2', 'b.txt'), 'b1\nB2 fixed\n');
});

test('a review that fixes nothing leaves the parts as they were', (t) => {
  const { root } = splitRepo(t);
  const tip = run(root, ['rev-parse', 'feature/x-part-2']);
  stageAll(opts(root));
  assert.strictEqual(splitFixups(opts(root)), 'NOTHING_STAGED');
  assert.strictEqual(run(root, ['symbolic-ref', 'HEAD']).trim(), 'refs/heads/feature/x-part-2');
  assert.strictEqual(run(root, ['rev-parse', 'HEAD']), tip);
});

// 2026-11-26: a review fix moved a helper into a file of its own. The file went to the last part,
// its import into part 1 - and part 1 could not compile on its own any more.
test('a new file goes to the earliest part whose fix names it, and a new file it names comes along', (t) => {
  const { root, write } = splitRepo(t);
  write('a.txt', "a1\nimport { helper } from './helper.util';\na3\n");   // part 1's line now needs the new file
  write('helper.util.ts', "import { shape } from './shape.type';\nexport const helper = 1;\n");
  write('shape.type.ts', 'export type shape = 1;\n');                      // named only by the new file
  write('helper.util.spec.ts', "import { helper } from './helper.util';\n"); // names it, nobody names the spec
  write('notes.md', 'nobody names this\n');
  run(root, ['add', '-A']);
  const out = splitFixups(opts(root));
  assert.deepStrictEqual(JSON.parse(out.slice('FIXUPS_APPLIED '.length)), { 1: 3, 2: 2 });
  assert.match(show(root, 'feature/x-part-1', 'helper.util.ts'), /export const helper/);
  assert.match(show(root, 'feature/x-part-1', 'shape.type.ts'), /export type shape/);
  assert.throws(() => show(root, 'feature/x-part-1', 'helper.util.spec.ts'), 'a spec nobody needs stays in the last part');
  assert.throws(() => show(root, 'feature/x-part-1', 'notes.md'));
  assert.match(show(root, 'feature/x-part-2', 'helper.util.spec.ts'), /helper/);
  assert.strictEqual(show(root, 'feature/x-part-2', 'notes.md'), 'nobody names this\n');
  assert.strictEqual(run(root, ['status', '--porcelain']), '');
  // The feature as a whole is what was staged.
  assert.match(show(root, 'feature/x-part-2', 'a.txt'), /helper\.util/);
});

test('referenceName is the name an import uses; short and index names place nothing', () => {
  assert.strictEqual(referenceName('src/app/utils/map-path.util.ts'), 'map-path.util');
  assert.strictEqual(referenceName('src/app/x/x.component.html'), 'x.component.html');
  assert.strictEqual(referenceName('src/app/models/index.ts'), null);
  assert.strictEqual(referenceName('a.ts'), null);
});

test('--take gives the whole change of a path to one part: earlier parts hold the base, the feature stays as it is', (t) => {
  const { root, write } = splitRepo(t);
  fs.mkdirSync(path.join(root, 'feat'));
  write('feat/one.txt', 'one\n');
  run(root, ['add', '-A']);
  run(root, ['commit', '-q', '--amend', '--no-edit']);                     // part 2 adds a folder part 1 needs
  const before = { p1: run(root, ['rev-parse', 'feature/x-part-1']).trim(), p2: run(root, ['rev-parse', 'feature/x-part-2']).trim(),
    tree: run(root, ['rev-parse', 'feature/x-part-2^{tree}']).trim() };
  const out = splitFixups({ ...opts(root), take: [{ path: 'feat/', part: 1 }, { path: 'a.txt', part: 2 }] });
  assert.strictEqual(out, 'FIXUPS_APPLIED {"taken":2}');
  assert.strictEqual(show(root, 'feature/x-part-1', 'feat/one.txt'), 'one\n', 'the folder moved to part 1');
  assert.throws(() => show(root, 'feature/x-part-1', 'a.txt'), 'part 1 gave its file to part 2: it holds the base, which has none');
  assert.strictEqual(show(root, 'feature/x-part-2', 'a.txt'), 'a1\na2\na3\n');
  assert.strictEqual(run(root, ['rev-parse', 'feature/x-part-2^{tree}']).trim(), before.tree, 'the feature did not change');
  assert.strictEqual(run(root, ['rev-parse', 'feature/x-part-2^']).trim(), run(root, ['rev-parse', 'feature/x-part-1']).trim());
  assert.strictEqual(run(root, ['status', '--porcelain']), '');
  assert.deepStrictEqual(run(root, ['log', '--format=%s', 'main..HEAD']).trim().split('\n'), ['feat: x (part 2/2)', 'feat: x (part 1/2)']);
  // The tips it replaced are kept.
  assert.strictEqual(run(root, ['rev-parse', 'refs/doh/split-backup/feature/x-part-1']).trim(), before.p1);
  assert.strictEqual(run(root, ['rev-parse', 'refs/doh/split-backup/feature/x-part-2']).trim(), before.p2);
});

test('--take works together with staged fixes, and refuses a path or a part that does not exist', (t) => {
  const { root, write } = splitRepo(t);
  write('b.txt', 'B1 fixed\nb2\n');                                       // part 2's line, staged
  run(root, ['add', '-A']);
  assert.match(splitFixups({ ...opts(root), take: [{ path: 'nowhere', part: 1 }] }), /^FIXUPS_KEPT --take=nowhere:1: neither the base nor the feature has that path/);
  assert.match(splitFixups({ ...opts(root), take: [{ path: 'a.txt', part: 3 }] }), /^FIXUPS_KEPT --take=<path>:<part> takes a path of the project and a part 1\.\.2/);
  assert.strictEqual(run(root, ['diff', '--cached', '--name-only']).trim(), 'b.txt', 'a refused call leaves the fixes staged');
  // shared.txt as the base has it in part 1, as the feature has it in part 2; the staged fix still finds its part.
  assert.strictEqual(splitFixups({ ...opts(root), take: [{ path: 'shared.txt', part: 2 }] }), 'FIXUPS_APPLIED {"2":1,"taken":1}');
  assert.strictEqual(show(root, 'feature/x-part-1', 'shared.txt'), 'base 1\nbase 2\n');
  assert.strictEqual(show(root, 'feature/x-part-2', 'shared.txt'), 'base 1\nbase 2\npart 1\npart 2\n');
  assert.strictEqual(show(root, 'feature/x-part-2', 'b.txt'), 'B1 fixed\nb2\n');
});
