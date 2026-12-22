import assert from 'node:assert/strict';
import { request as rawRequest } from 'node:http';
import { afterEach, beforeEach, test } from 'node:test';
import { createApp } from '../lib/app.js';
import { createGitHub, parsePullUrl } from '../lib/github.js';
import { openStore } from '../lib/store.js';
import { startFakeGitHub } from './fake-github.js';

const PR = 'https://github.com/octo/demo/pull/7';
const FILE = 'src/total.js';
let gh, app, base;

beforeEach(async () => {
  gh = await startFakeGitHub();
  app = createApp({ store: openStore(':memory:'), github: createGitHub({ baseUrl: gh.url, getToken: async () => 'test' }) });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.address().port}`;
});
afterEach(() => { app.close(); gh.close(); });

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
