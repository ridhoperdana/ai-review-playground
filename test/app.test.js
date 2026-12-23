import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as rawRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../lib/app.js';
import { createClaude } from '../lib/claude.js';
import { createGitHub, findCliTokens, parsePullUrl } from '../lib/github.js';
import { numberLines } from '../lib/mcp.js';
import { openStore } from '../lib/store.js';
import { startFakeGitHub } from './fake-github.js';

const PR = 'https://github.com/octo/demo/pull/7';
const FILE = 'src/total.js';
const FAKE_CLAUDE = fileURLToPath(new URL('./fake-claude.js', import.meta.url));
const TEMP = mkdtempSync(join(tmpdir(), 'ai-review-'));
const RULES = join(TEMP, 'rules.md');
let gh, app, base, claude;

beforeEach(async () => {
  gh = await startFakeGitHub();
  await startApp(FAKE_CLAUDE);
});
afterEach(() => { claude.stopAll(); app.close(); gh.close(); delete process.env.FAKE_CLAUDE; rmSync(RULES, { force: true }); });
after(() => rmSync(TEMP, { recursive: true }));

async function startApp(command) {
  claude = createClaude({ command });
  app = createApp({ store: openStore(':memory:'), github: createGitHub({ baseUrl: gh.url, getToken: async () => 'test', getOtherTokens: async () => ['test-again', 'expired', 'work'] }), claude, rulesPath: RULES });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.address().port}`;
}

async function call(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...headers },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: res.headers.get('content-type').includes('json') ? JSON.parse(text) : text };
}
const agent = (method, path, body) => call(method, path, body);
const human = (method, path, body) => call(method, path, body, { Origin: base });
const open = async () => (await human('POST', '/api/sessions', { url: PR })).data.id;
const comments = async (id) => (await agent('GET', `/api/sessions/${id}/comments`)).data.comments;

/** Waits until Claude's run on this session matches, then returns it. */
async function claudeRun(id, matches) {
  for (let i = 0; i < 200; i++) {
    const run = (await agent('GET', `/api/sessions/${id}/comments`)).data.claude;
    if (run && matches(run)) return run;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Claude never got there');
}

test('parses PR links and rejects everything else', () => {
  const ref = { owner: 'octo', repo: 'demo.js', number: 7 };
  for (const ok of ['https://github.com/octo/demo.js/pull/7', 'github.com/octo/demo.js/pull/7/files#diff-1', 'octo/demo.js#7', ' https://github.com/octo/demo.js/pull/7?w=1 ']) {
    assert.deepEqual(parsePullUrl(ok), ref);
  }
  for (const bad of ['', undefined, 'https://github.com/octo/demo/issues/7', 'https://evil.com/github.com/octo/demo/pull/7', 'https://github.com/octo/demo/pull/7x']) {
    assert.throws(() => parsePullUrl(bad), { status: 400 });
  }
});

test('the agent diff shows the side and line number of every row', async () => {
  const { data } = await agent('GET', `/api/sessions/${await open()}/diff`);
  assert.match(data, /^LEFT {6}2 - {3}let sum = 0$/m);
  assert.match(data, /^RIGHT {5}2 \+ {3}let sum = 0;$/m);
  assert.match(data, /^RIGHT {4}22 \+ const b = 3;$/m);
  assert.match(data, /logo\.png \[added\]\n\(no text diff/);
  assert.doesNotMatch(data, /No newline/);
});

test('only approved comments reach GitHub, then the session is gone', async () => {
  const id = await open();
  const posted = await agent('POST', `/api/sessions/${id}/comments`, {
    author: 'claude',
    comments: [
      { path: FILE, start_line: 2, line: 3, body: 'range' },
      { path: FILE, line: 2, side: 'LEFT', body: 'removed line' },
      { path: FILE, line: 22, body: 'never decided' },
    ],
  });
  const [range, removed] = posted.data.ids;
  assert.deepEqual((await comments(id)).map((c) => [c.author, c.status]), Array(3).fill(['claude', 'pending']));

  await human('POST', `/api/sessions/${id}/comments`, { path: FILE, line: 4, body: 'mine' });
  await human('PATCH', `/api/sessions/${id}/comments/${range}`, { status: 'approved', body: 'edited range' });
  await human('PATCH', `/api/sessions/${id}/comments/${removed}`, { status: 'approved' });

  const result = await human('POST', `/api/sessions/${id}/submit`, { event: 'COMMENT', body: '', headSha: 'sha1' });
  assert.equal(result.status, 200);
  assert.deepEqual(gh.state.reviews, [{
    commit_id: 'sha1',
    event: 'COMMENT',
    comments: [
      { path: FILE, body: 'edited range', side: 'RIGHT', line: 3, start_line: 2, start_side: 'RIGHT' },
      { path: FILE, body: 'removed line', side: 'LEFT', line: 2 },
      { path: FILE, body: 'mine', side: 'RIGHT', line: 4 },
    ],
  }]);
  assert.equal((await agent('GET', `/api/sessions/${id}`)).status, 404);
});

test('agents cannot approve, delete or submit', async () => {
  const id = await open();
  const { data } = await agent('POST', `/api/sessions/${id}/comments`, { path: FILE, line: 2, body: 'x', status: 'approved' });
  assert.equal((await comments(id))[0].status, 'pending');
  for (const [method, path, body] of [
    ['PATCH', `/comments/${data.ids[0]}`, { status: 'approved' }],
    ['DELETE', `/comments/${data.ids[0]}`],
    ['DELETE', ''],
    ['POST', '/submit', { event: 'APPROVE', headSha: 'sha1' }],
    ['POST', '/claude'],
    ['DELETE', '/claude'],
  ]) {
    assert.equal((await agent(method, `/api/sessions/${id}${path}`, body)).status, 403, `${method} ${path}`);
  }
  assert.equal(gh.state.reviews.length, 0);
});

test('one bad comment rejects the batch and says which lines are allowed', async () => {
  const id = await open();
  const bad = [
    { path: FILE, line: 2, body: 'fine' },
    { path: FILE, line: 10, body: 'outside the diff' },
    { path: FILE, start_line: 4, line: 21, body: 'spans two hunks' },
    { path: 'nope.js', line: 1, body: 'wrong file' },
    { path: 'logo.png', line: 1, body: 'binary' },
    { path: FILE, line: 2, body: '  ' },
    null,
  ];
  const { status, data } = await agent('POST', `/api/sessions/${id}/comments`, { comments: bad });
  assert.equal(status, 422);
  assert.deepEqual(data.errors.map((e) => e.index), [1, 2, 3, 4, 5, 6]);
  assert.match(data.errors[0].error, /Commentable RIGHT lines: 1-5, 21-22/);
  assert.deepEqual(await comments(id), []);
});

test('after new commits, comments follow their code or lose their approval', async () => {
  const id = await open();
  for (const [line, body] of [[2, 'moves'], [22, 'code goes away']]) {
    await human('POST', `/api/sessions/${id}/comments`, { path: FILE, line, body });
  }
  gh.state.pull.head.sha = 'sha2';
  gh.state.files[0].patch = '@@ -1,2 +1,4 @@\n+// new first line\n function total(items) {\n+  let sum = 0;\n   return sum;';

  const blocked = await human('POST', `/api/sessions/${id}/submit`, { event: 'COMMENT', headSha: 'sha1' });
  assert.equal(blocked.status, 409);

  assert.equal(await open(), id, 'opening the same PR refreshes the same session');
  const [moved, lost] = await comments(id);
  assert.deepEqual([moved.line, moved.status, moved.stale], [3, 'approved', false]);
  assert.deepEqual([lost.status, lost.stale], ['pending', true]);
  assert.equal((await human('PATCH', `/api/sessions/${id}/comments/${lost.id}`, { status: 'approved' })).status, 409);

  const oldTab = await human('POST', `/api/sessions/${id}/submit`, { event: 'COMMENT', headSha: 'sha1' });
  assert.equal(oldTab.status, 409, 'a tab still showing the old diff cannot submit');
  await human('POST', `/api/sessions/${id}/submit`, { event: 'COMMENT', headSha: 'sha2' });
  assert.deepEqual(gh.state.reviews[0].comments.map((c) => [c.body, c.line]), [['moves', 3]]);
});

test('a review GitHub refuses keeps the session and shows the reason', async () => {
  const id = await open();
  await human('POST', `/api/sessions/${id}/comments`, { path: FILE, line: 2, body: 'keep me' });
  gh.state.failReview = { message: 'Unprocessable Entity', errors: ['Can not approve your own pull request'] };
  const { status, data } = await human('POST', `/api/sessions/${id}/submit`, { event: 'APPROVE', headSha: 'sha1' });
  assert.equal(status, 422);
  assert.match(data.error, /Can not approve your own pull request/);
  assert.equal((await comments(id)).length, 1);
});

test('lists the accounts you can post as, without their tokens', async () => {
  const { data } = await human('GET', '/api/accounts');
  assert.deepEqual(data, [{ login: 'reviewer', email: null }, { login: 'reviewer-work', email: 'reviewer@work.example' }]);
});

test('posts as the chosen account, and never falls back to another one', async () => {
  const submit = async (account) => {
    const id = await open();
    return human('POST', `/api/sessions/${id}/submit`, { event: 'COMMENT', body: 'hi', headSha: 'sha1', account });
  };
  for (const unknown of ['stranger', '', null]) {
    const { status, data } = await submit(unknown);
    assert.equal(status, 400);
    assert.match(data.error, /not signed in/);
  }
  assert.deepEqual(gh.state.postedAs, []);
  assert.equal((await submit('reviewer-work')).status, 200);
  assert.equal((await submit('reviewer')).status, 200);
  assert.equal((await submit(undefined)).status, 200);
  assert.deepEqual(gh.state.postedAs, ['reviewer-work', 'reviewer', 'reviewer']);
});

test('finds every GitHub CLI account, even if one of them is broken', async () => {
  const bin = join(TEMP, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
[ -n "$GITHUB_TOKEN$GH_TOKEN" ] && exit 9
if [ "$2" = status ]; then
  echo 'github.com'
  echo '  ✓ Logged in to github.com account me (keyring)'
  echo '  X Failed to log in to github.com account broken (keyring)'
  echo '  ✓ Logged in to github.com account me-work (/home/me/.config/gh/hosts.yml)'
  exit 1
fi
[ "$2 $3" = 'token --user' ] && echo "token-of-$4"
`, { mode: 0o755 });
  const { PATH, GITHUB_TOKEN } = process.env;
  try {
    process.env.PATH = bin + delimiter + PATH;
    process.env.GITHUB_TOKEN = 'from-env';
    assert.deepEqual(await findCliTokens(), ['token-of-me', 'token-of-me-work']);
    process.env.PATH = join(TEMP, 'empty');
    assert.deepEqual(await findCliTokens(), [], 'no gh installed');
  } finally {
    process.env.PATH = PATH;
    if (GITHUB_TOKEN === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = GITHUB_TOKEN;
  }
});

test('loads every page of files', async () => {
  gh.state.files = Array.from({ length: 230 }, (_, i) => ({ filename: `f${i}.js`, status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+x' }));
  assert.equal((await agent('GET', `/api/sessions/${await open()}`)).data.files.length, 230);
});

test('other websites cannot reach the API', async () => {
  assert.equal((await call('POST', '/api/sessions', { url: PR }, { Origin: 'https://evil.example' })).status, 403);
  const status = await new Promise((resolve) => {
    rawRequest(`${base}/api/sessions`, { headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); }).end();
  });
  assert.equal(status, 403);
});

test('Claude reviews through its two tools and its drafts wait for you', async () => {
  const { status, version, problem } = (await human('GET', '/api/claude')).data;
  assert.deepEqual([status, version, problem], ['ready', '9.9.9', null]);
  const id = await open();
  assert.equal((await human('POST', `/api/sessions/${id}/claude`, {})).status, 200);
  const run = await claudeRun(id, (r) => r.state !== 'running');
  assert.deepEqual([run.state, run.added], ['done', 1]);
  assert.deepEqual((await comments(id)).map((c) => [c.author, c.status, c.body]), [['Claude', 'pending', 'from claude']]);

  const { sawDiff, tools, bad, reads } = JSON.parse(run.message);
  assert.equal(sawDiff, true);
  assert.equal(tools, '', 'no built-in tools such as Bash');
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /Commentable RIGHT lines: 1-5, 21-22/);
  assert.equal(reads[0], '1\t// at sha1\n2\tfunction total() {}\n');
  assert.equal(reads[1], 'src/\nlogo.png');
  assert.match(reads[2], /must not contain/);
  assert.match(reads[3], /There is no "nope.js"/);
});

test('Claude runs with the model and effort you pick, or its own defaults', async (t) => {
  process.env.CLAUDE_CODE_EFFORT_LEVEL = 'low';
  t.after(() => delete process.env.CLAUDE_CODE_EFFORT_LEVEL);
  const id = await open();
  const start = (choice) => human('POST', `/api/sessions/${id}/claude`, choice);
  const { models, efforts } = (await human('GET', '/api/claude')).data;
  for (const [choice, expected] of [
    [{ model: '', effort: '' }, [null, null, 'low']],
    [{ model: models[0], effort: '' }, [models[0], null, 'low']],
    [{ model: models[1], effort: efforts[2] }, [models[1], efforts[2], null]],
  ]) {
    assert.equal((await start(choice)).status, 200);
    const run = await claudeRun(id, (r) => r.state !== 'running');
    assert.deepEqual(JSON.parse(run.message).choice, expected);
  }
  for (const bad of [{ model: '--help' }, { effort: 'huge' }, { model: false }, { effort: 0 }, { model: null }]) {
    assert.equal((await start(bad)).status, 400, JSON.stringify(bad));
  }
});

test('rules.md is optional, and is sent to Claude and other agents as it is now', async () => {
  const id = await open();
  const prompts = async () => {
    await human('POST', `/api/sessions/${id}/claude`, {});
    const run = await claudeRun(id, (r) => r.state !== 'running');
    return [JSON.parse(run.message).prompt, (await agent('GET', `/api/sessions/${id}/prompt`)).data];
  };
  for (const prompt of await prompts()) assert.doesNotMatch(prompt, /my_rules|undefined/);

  for (const rules of ['- Flag missing tests', '- Only security']) {
    writeFileSync(RULES, `\n${rules}\n`);
    for (const prompt of await prompts()) assert.ok(prompt.includes(`<my_rules>\n${rules}\n</my_rules>`));
  }

  writeFileSync(RULES, ' \n');
  for (const prompt of await prompts()) assert.doesNotMatch(prompt, /my_rules/);
});

test('a running review can be stopped, and new commits stop it too', async () => {
  process.env.FAKE_CLAUDE = 'hang';
  const id = await open();
  const start = () => human('POST', `/api/sessions/${id}/claude`, {});
  await start();
  await claudeRun(id, (r) => r.added === 1);
  assert.equal((await start()).status, 409, 'one review at a time');
  await human('DELETE', `/api/sessions/${id}/claude`);
  assert.equal((await claudeRun(id, () => true)).state, 'stopped');
  assert.equal((await comments(id)).length, 1, 'drafts it already added are kept');

  await start();
  await claudeRun(id, (r) => r.added === 1);
  await open();
  assert.equal((await claudeRun(id, () => true)).state, 'running', 'a refresh without new commits changes nothing');
  gh.state.pull.head.sha = 'sha2';
  await open();
  const run = await claudeRun(id, () => true);
  assert.equal(run.state, 'stopped');
  assert.match(run.message, /new commits/);
});

test('says why Claude could not review', async () => {
  const id = await open();
  for (const [mode, message] of [['limit', /usage limit/], ['crash', /boom/], ['offline', /could not connect back/]]) {
    process.env.FAKE_CLAUDE = mode;
    await human('POST', `/api/sessions/${id}/claude`, {});
    const run = await claudeRun(id, (r) => r.state !== 'running');
    assert.equal(run.state, 'failed', mode);
    assert.match(run.message, message);
  }

  process.env.FAKE_CLAUDE = 'signed-out';
  const refused = await human('POST', `/api/sessions/${id}/claude`, {});
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /claude auth login/);

  app.close();
  await startApp('/nowhere/claude');
  assert.equal((await human('GET', '/api/claude')).data.status, 'missing');

  app.close();
  await startApp(fileURLToPath(new URL('./fake-github.js', import.meta.url))); // exists, but is not executable
  const broken = (await human('GET', '/api/claude')).data;
  assert.equal(broken.status, 'broken');
  assert.match(broken.problem, /could not start: .*EACCES/);
});

test('the MCP endpoint only works for a running review', async () => {
  assert.equal((await agent('POST', '/mcp/made-up', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 404);
  assert.equal((await agent('GET', '/mcp/made-up')).status, 405);
});

test('long files and long lines are never cut silently', () => {
  const text = Array.from({ length: 5000 }, (_, i) => `line ${i + 1} ${'x'.repeat(20)}`).join('\n');
  const next = Number(/start_line (\d+)\)$/.exec(numberLines(text))[1]);
  assert.ok(numberLines(text, next).startsWith(`${next}\tline ${next} `));
  assert.match(numberLines('one\ntwo', 9), /only 2 lines/);
  assert.match(numberLines('y'.repeat(2500)), /^1\ty{2000} \(line cut, 500 more characters not shown\)\n$/);
});
