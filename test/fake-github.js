import { createServer } from 'node:http';

const PATCH = [
  '@@ -1,4 +1,5 @@ function total(items) {',
  ' function total(items) {',
  '-  let sum = 0',
  '+  let sum = 0;',
  '+  // add <b>everything</b>',
  '   return sum;',
  ' }',
  '@@ -20,2 +21,2 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '\\ No newline at end of file',
].join('\n');

/** Who owns each token. */
const USERS = {
  test: { login: 'reviewer', email: null },
  'test-again': { login: 'reviewer', email: null },
  work: { login: 'reviewer-work', email: 'reviewer@work.example' },
};

/** Stands in for api.github.com so tests never post anywhere real. */
export async function startFakeGitHub() {
  const state = {
    reviews: [],
    postedAs: [],
    failReview: null,
    pull: {
      html_url: 'https://github.com/octo/demo/pull/7', title: 'Fix totals', body: 'Fixes `total`.', user: { login: 'someone' },
      state: 'open', merged: false, draft: false, base: { ref: 'main' }, head: { ref: 'fix', sha: 'sha1' },
      additions: 3, deletions: 2, changed_files: 2,
    },
    files: [
      { filename: 'src/total.js', status: 'modified', additions: 3, deletions: 2, patch: PATCH },
      { filename: 'logo.png', status: 'added', additions: 0, deletions: 0 },
    ],
  };
  const server = createServer(async (req, res) => {
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    const user = USERS[req.headers.authorization?.replace('Bearer ', '')];
    if (pathname === '/user') return user ? send(200, user) : send(401, { message: 'Bad credentials' });
    if (pathname === '/repos/octo/demo/pulls/7') return send(200, state.pull);
    if (pathname === '/repos/octo/demo/pulls/7/files') {
      const page = Number(searchParams.get('page'));
      return send(200, state.files.slice((page - 1) * 100, page * 100));
    }
    if (pathname === '/repos/octo/demo/contents/src/total.js') {
      return send(200, { type: 'file', encoding: 'base64', content: Buffer.from(`// at ${searchParams.get('ref')}\nfunction total() {}`).toString('base64') });
    }
    if (pathname === '/repos/octo/demo/contents/') return send(200, [{ type: 'dir', path: 'src' }, { type: 'file', path: 'logo.png' }]);
    if (pathname === '/repos/octo/demo/pulls/7/reviews' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      if (state.failReview) return send(422, state.failReview);
      state.reviews.push(JSON.parse(raw));
      state.postedAs.push(user?.login);
      return send(200, { html_url: 'https://github.com/octo/demo/pull/7#pullrequestreview-1' });
    }
    send(404, { message: 'Not Found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
