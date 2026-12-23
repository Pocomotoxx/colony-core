import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../cli/commands.js';
import { scanBashCommand } from '../hook/bash-rules.js';
import { evaluatePreToolUse } from '../hook/pretool.js';
import { findProtectedWrite } from '../hook/shell-paths.js';

// The decisions of docs/THREAT-MODEL.md, one by one.

let root: string;
let n = 0;
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'colony-threat-'));
});
after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function project() {
  const dir = path.join(root, `p${n++}`);
  await fs.mkdir(dir);
  const run = async (...args: string[]) => {
    const { code, output } = await runCommand(args, dir);
    return { code, out: output as any };
  };
  assert.equal((await run('boot')).code, 0);
  assert.equal((await run('task', 'add', 'One', 'First', '--role', 'engineer')).code, 0);
  assert.equal((await run('task', 'add', 'Two', 'Second', '--role', 'engineer')).code, 0);
  return { dir, run, file: (name: string) => path.join(dir, '.colony', name) };
}

const shell = (command: string) => evaluatePreToolUse({ tool_name: 'Bash', tool_input: { command } }, root);

// ---- a hold is released by the user

test('releasing a hold asks the user; placing one, or a reason that mentions a release, does not', async () => {
  for (const command of [
    'node dist/cli.js hold release t1 --as director --note "user said ok"',
    'node "/a/dist/cli.js" --dir "/work/R&D" hold release t1 --as director --note x',
    'colony hold --as director --note x release t1',
    'colony "hold" "release" t1',
    'bash -c "node cli.js hold release t1"',
    'bash -c "node \\"/a/cli.js\\" hold release t1"',
    'echo "$(node cli.js hold release t1)"',
  ]) assert.equal((await shell(command)).decision, 'ask', command);
  for (const command of [
    'node dist/cli.js hold t1 --as auditor --reason "release it later"',
    'node dist/cli.js claim release t1 --as engineer',
    'node dist/cli.js task list',
  ]) assert.equal((await shell(command)).decision, 'allow', command);
});

test('the rules for colony commands stay fast on a long command', () => {
  for (const text of ['cli hold ', 'colony ', 'bash -c "cli hold ', '`cli hold ']) {
    const started = Date.now();
    scanBashCommand(text.repeat(5000));
    assert.ok(Date.now() - started < 2000, `${text}: took ${Date.now() - started} ms`);
  }
});

// ---- the colony's own program

test("a shell write into the colony's program files is refused, also through cd and a Git Bash path", async () => {
  const colony = path.join(root, 'tool');
  const inside = path.join(colony, 'work');
  await fs.mkdir(path.join(colony, 'dist'), { recursive: true });
  await fs.mkdir(inside);
  const judge = (command: string, projectDir = inside) => findProtectedWrite(command, projectDir, projectDir, colony)?.decision ?? 'allow';
  const slash = colony.replace(/\\/g, '/');
  assert.equal(judge(`echo x > "${colony}/dist/cli.js"`), 'deny');
  assert.equal(judge(`rm "${slash}/rulesets/sources.json"`), 'deny');
  assert.equal(judge(`cd "${slash}/dist" && echo x > cli.js`), 'deny');
  assert.equal(judge('echo x > ../package.json'), 'deny');
  assert.equal(judge(`mv "${slash}" "${slash}-old"`), 'deny');
  if (process.platform === 'win32') {
    const bash = slash.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`);
    assert.equal(judge(`echo x > "${bash}/dist/cli.js"`), 'deny');
    assert.equal(judge(`echo x > "${bash}/work/.colony/ledger.json"`), 'deny');
  }
  // a project inside the colony's folder stays writable, and so does everything else outside the program
  assert.equal(judge('echo x > notes.txt'), 'allow');
  assert.equal(judge('echo x > dist/out.js'), 'allow');
  assert.equal(judge('echo x > ../README.md'), 'allow');
  assert.equal(judge(`cat "${slash}/dist/cli.js" > copy.js`), 'allow');
  // developing the colony itself
  assert.equal(judge('echo x > src/index.ts', colony), 'allow');
});

test('the guard protects the folder it really runs from', async () => {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');
  assert.equal((await shell(`echo x > "${cli}"`)).decision, 'deny');
});

// ---- a deleted integrity record

test('a deleted integrity record stops the colony once a boot recorded that it exists', async () => {
  const { run, file } = await project();
  await fs.writeFile(file('ledger.json'), (await fs.readFile(file('ledger.json'), 'utf-8')).replace('First', 'Forged'));
  await fs.rm(file('integrity.json'));
  const status = await run('status');
  assert.equal(status.code, 2);
  assert.match(status.out.error, /something deleted it/);
  assert.equal((await run('boot')).code, 2);
  assert.equal((await run('boot')).code, 2, 'a blocked boot does not forget it');
  assert.equal((await run('boot', '--accept-changes')).code, 0);
  assert.equal((await run('status')).code, 0);
});

for (const also of [[], ['integrity.json'], ['boot.json']]) {
  test(`a deleted ledger is not taken for a new project (${['ledger.json', ...also].join(', ')} deleted)`, async () => {
    const { run, file } = await project();
    const ledger = await fs.readFile(file('ledger.json'), 'utf-8');
    for (const name of ['ledger.json', ...also]) await fs.rm(file(name));
    assert.equal((await run('status')).code, 2);
    const boot = await run('boot');
    assert.equal(boot.code, 2);
    assert.match(boot.out.boot.problems.join(), /ledger\.json is missing/);
    await assert.rejects(fs.access(file('ledger.json')), 'a blocked boot does not write an empty ledger');

    if (also.length === 0) {
      await fs.writeFile(file('ledger.json'), ledger);
      assert.equal((await run('boot')).code, 0, 'putting the file back is enough');
      assert.equal((await run('status')).out.tasks.length, 2);
      await fs.rm(file('ledger.json'));
    }
    const accepted = await run('boot', '--accept-changes');
    assert.equal(accepted.code, 0);
    assert.match(accepted.out.boot.notes.join(), /empty ledger/);
    assert.equal((await run('status')).out.tasks.length, 0);
  });
}

// ---- changed rules

test('boot names the rules that changed since the last boot, and logs it once', async () => {
  const { run, file } = await project();
  assert.equal((await run('boot')).out.boot.ruleChanges, undefined);
  await fs.appendFile(file('rules/10-evidence.md'), '- new rule\n');
  const stopped = await run('status');
  assert.equal(stopped.code, 2);
  assert.match(stopped.out.error, /10-evidence\.md changed/);
  const boot = await run('boot');
  assert.equal(boot.code, 0);
  assert.deepEqual(boot.out.boot.ruleChanges, [{ path: '.colony/rules/10-evidence.md', change: 'changed' }]);
  assert.match(boot.out.boot.notes.join(), /10-evidence\.md \(changed\)/);
  assert.equal((await run('boot')).out.boot.ruleChanges, undefined);
  assert.equal((await run('audit', 'list', '--type', 'rules.changed')).out.entries.length, 1);
});

test('a boot that saves nothing does not swallow a rule change', async () => {
  const { run, file } = await project();
  const ledger = await fs.readFile(file('ledger.json'), 'utf-8');
  await fs.writeFile(file('ledger.json'), ledger + '\n');
  await fs.appendFile(file('rules/10-evidence.md'), '- new rule\n');
  assert.equal((await run('boot')).code, 2);
  await fs.writeFile(file('ledger.json'), ledger);
  const boot = await run('boot');
  assert.equal(boot.code, 0);
  assert.equal(boot.out.boot.ruleChanges.length, 1);
  assert.equal((await run('audit', 'list', '--type', 'rules.changed')).out.entries.length, 1);
});

// ---- a damaged audit log

for (const [name, damage, kept] of [
  ['a half-written last line', (t: string) => t + '{"seq":', 2],
  ['a line that is not an entry', (t: string) => t + 'null\n', 2],
  ['a broken chain', (t: string) => t.replace(/"at":\d+/g, '"at":1'), 0],
] as Array<[string, (t: string) => string, number]>) {
  test(`${name} in the audit log: boot stops, --accept-changes keeps the valid entries and the damaged file`, async () => {
    const { dir, run, file } = await project();
    const damaged = damage(await fs.readFile(file('audit.jsonl'), 'utf-8'));
    await fs.writeFile(file('audit.jsonl'), damaged);
    const boot = await run('boot');
    assert.equal(boot.code, 2);
    assert.match(boot.out.boot.problems.join(), /--accept-changes/);
    assert.equal(await fs.readFile(file('audit.jsonl'), 'utf-8'), damaged, 'a plain boot changes nothing');

    const accepted = await run('boot', '--accept-changes');
    assert.equal(accepted.code, 0, JSON.stringify(accepted.out.boot?.problems));
    const copies = (await fs.readdir(path.join(dir, '.colony'))).filter((f) => f.startsWith('audit.jsonl.damaged-'));
    assert.equal(copies.length, 1);
    assert.equal(await fs.readFile(file(copies[0]), 'utf-8'), damaged);
    const [entry] = (await run('audit', 'list', '--type', 'audit.recovered')).out.entries;
    assert.equal(entry.payload.kept, kept);
    assert.equal(entry.payload.backup, copies[0]);
    assert.equal((await run('audit', 'verify')).code, 0);
    assert.equal((await run('boot')).code, 0);
    assert.equal((await run('task', 'add', 'Three', 'Third', '--role', 'engineer')).code, 0);
  });
}

test('an audit log cut below the last boot can be accepted', async () => {
  const { run, file } = await project();
  assert.equal((await run('boot')).code, 0);
  await fs.writeFile(file('audit.jsonl'), '');
  assert.equal((await run('boot')).code, 2);
  assert.equal((await run('boot', '--accept-changes')).code, 0);
  assert.equal((await run('status')).code, 0);
});
