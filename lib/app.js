import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { annotate, describeRanges, rangeText } from './diff.js';
import { HttpError, parsePullUrl } from './github.js';
import { answerMcp, numberLines } from './mcp.js';
import { checkChoice } from './claude.js';
import { agentPrompt, claudePrompt } from './prompt.js';

const PUBLIC = new URL('../public/', import.meta.url);
const STATIC = {
  '/app.js': 'text/javascript',
  '/style.css': 'text/css',
  '/vendor/highlight.min.js': 'text/javascript',
};
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MAX_BODY = 5 * 1024 * 1024;
const EVENTS = ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'];
const STATUSES = ['pending', 'approved', 'rejected'];

async function readJson(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'Send JSON with the header Content-Type: application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request is too large');
    chunks.push(chunk);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON');
  }
  if (data === null || typeof data !== 'object') throw new HttpError(400, 'Request body must be a JSON object');
  return data;
}

/** The optional rules.md, or '' if there is none. Read on every review, so edits need no restart. */
async function readRules(path) {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

/** Checks a comment against the diff now, because one bad line makes GitHub reject the whole review. */
function checkComment(files, input) {
  if (input === null || typeof input !== 'object') return { error: 'must be an object' };
  const { path, side = 'RIGHT', line, body } = input;
  const startLine = input.start_line ?? line;
  if (typeof body !== 'string' || !body.trim()) return { error: 'body is required' };
  const file = files.find((f) => f.path === path);
  if (!file) return { error: `path "${path}" is not a changed file in this PR` };
  if (side !== 'RIGHT' && side !== 'LEFT') return { error: 'side must be "RIGHT" (new code) or "LEFT" (removed code)' };
  if (!Number.isInteger(line) || !Number.isInteger(startLine)) return { error: 'line and start_line must be integers' };
  if (startLine > line) return { error: 'start_line must not be after line' };
  const snippet = rangeText(file, side, startLine, line);
  if (snippet === null) {
    const where = startLine === line ? `line ${line}` : `lines ${startLine}-${line}`;
    const ranges = describeRanges(file, side);
    return {
      error: ranges
        ? `${side} ${where} of ${path} is not inside one diff hunk. Commentable ${side} lines: ${ranges}`
        : `${path} has no commentable ${side} lines`,
    };
  }
  return { comment: { path, side, line, start_line: startLine, snippet, body: body.trim() } };
}

export function createApp({ store, github, claude, rulesPath }) {
  const submitting = new Set();

  const mustGetSession = (id) => {
    const session = store.getSession(Number(id));
    if (!session) throw new HttpError(404, 'This review session no longer exists. It may have been submitted or deleted.');
    return session;
  };

  const mustGetComment = (session, id) => {
    const comment = store.listComments(session).find((c) => c.id === Number(id));
    if (!comment) throw new HttpError(404, 'That comment no longer exists');
    return comment;
  };

  /** Saves all of the comments or none of them. `meta(input)` gives each one its author and status. */
  const addComments = (session, inputs, meta) => {
    if (!Array.isArray(inputs) || !inputs.length) throw new HttpError(400, 'comments must be a non-empty array');
    const checked = inputs.map((input) => checkComment(session.files, input));
    const errors = checked.flatMap(({ error }, index) => (error ? [{ index, error }] : []));
    if (errors.length) {
      throw new HttpError(422, `Nothing was saved. ${errors.map((e) => `Comment ${e.index}: ${e.error}`).join('; ')}`, errors);
    }
    return store.addComments(session.id, checked.map(({ comment }, i) => ({ ...comment, ...meta(inputs[i]) })));
  };

  const claudeTools = (run) => ({
    add_comments: ({ comments }) => {
      const ids = addComments(mustGetSession(run.sessionId), comments, () => ({ author: 'Claude', status: 'pending' }));
      run.added += ids.length;
      run.activity = 'Looking for more';
      return `Saved ${ids.length}.`;
    },
    read_file: async ({ path, start_line }) => {
      run.activity = `Reading ${path || 'the file list'}`;
      const { listing, text } = await github.readFile(mustGetSession(run.sessionId).ref, path, run.headSha);
      return listing ? listing.join('\n') : numberLines(text, start_line);
    },
  });

  const routes = [
    ['GET', /^\/api\/sessions$/, () => store.listSessions()],

    ['POST', /^\/api\/sessions$/, async ({ req }) => {
      const ref = parsePullUrl((await readJson(req)).url);
      const pull = await github.loadPull(ref);
      const id = store.saveSession(ref, pull);
      claude.diffChanged(id, pull.headSha);
      return { id };
    }],

    ['GET', /^\/api\/sessions\/(\d+)$/, ({ params }) => {
      const session = mustGetSession(params[0]);
      return { ...session, comments: store.listComments(session) };
    }],

    ['GET', /^\/api\/sessions\/(\d+)\/diff$/, ({ params }) => annotate(mustGetSession(params[0]).files)],

    ['GET', /^\/api\/sessions\/(\d+)\/prompt$/, async ({ params, origin }) => {
      const rules = await readRules(rulesPath);
      return agentPrompt(origin, mustGetSession(params[0]), rules);
    }],

    ['GET', /^\/api\/sessions\/(\d+)\/comments$/, ({ params }) => {
      const session = mustGetSession(params[0]);
      return { headSha: session.headSha, comments: store.listComments(session), claude: claude.status(session.id) };
    }],

    ['POST', /^\/api\/sessions\/(\d+)\/comments$/, async ({ req, params, fromBrowser }) => {
      const data = await readJson(req);
      const inputs = Array.isArray(data) ? data : data.comments ?? [data];
      // Who is asking decides the status. Agents can't mark their own drafts approved.
      const ids = addComments(mustGetSession(params[0]), inputs, (input) => ({
        author: fromBrowser ? null : String(input.author ?? data.author ?? 'agent').slice(0, 60),
        status: fromBrowser ? 'approved' : 'pending',
      }));
      return { ids };
    }],

    ['GET', /^\/api\/accounts$/, () => github.listAccounts()],

    ['GET', /^\/api\/claude$/, () => claude.check()],

    ['POST', /^\/api\/sessions\/(\d+)\/claude$/, async ({ req, params }) => {
      const choice = checkChoice(await readJson(req));
      await claude.mustBeReady();
      const rules = await readRules(rulesPath);
      const session = mustGetSession(params[0]);
      claude.start({
        sessionId: session.id,
        headSha: session.headSha,
        prompt: claudePrompt(session, store.listComments(session), rules),
        mcpUrl: `http://127.0.0.1:${req.socket.localPort}/mcp/`,
        choice,
      });
      return { ok: true };
    }, 'browser'],

    ['DELETE', /^\/api\/sessions\/(\d+)\/claude$/, ({ params }) => {
      claude.stop(mustGetSession(params[0]).id);
      return { ok: true };
    }, 'browser'],

    ['POST', /^\/mcp\/([\w-]+)$/, async ({ req, res, params }) => {
      const message = await readJson(req);
      const run = claude.runByToken(params[0]);
      if (!run) throw new HttpError(404, 'This review is not running');
      run.connected ||= message.method === 'tools/list';
      const answer = await answerMcp(message, claudeTools(run));
      if (!answer) res.statusCode = 202;
      return answer ?? '';
    }],

    // MCP clients ask for a stream of server messages. 405 tells them there isn't one.
    ['GET', /^\/mcp\/[\w-]+$/, () => { throw new HttpError(405, 'This endpoint only accepts POST'); }],

    ['PATCH', /^\/api\/sessions\/(\d+)\/comments\/(\d+)$/, async ({ req, params }) => {
      const { body, status } = await readJson(req);
      const comment = mustGetComment(mustGetSession(params[0]), params[1]);
      if (body !== undefined && (typeof body !== 'string' || !body.trim())) throw new HttpError(400, 'A comment cannot be empty');
      if (status !== undefined && !STATUSES.includes(status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
      if (status === 'approved' && comment.stale) throw new HttpError(409, 'The code this comment was about has changed, so it cannot be posted');
      store.updateComment(comment.id, { body: body?.trim(), status });
      return { ok: true };
    }, 'browser'],

    ['DELETE', /^\/api\/sessions\/(\d+)\/comments\/(\d+)$/, ({ params }) => {
      store.deleteComment(mustGetComment(mustGetSession(params[0]), params[1]).id);
      return { ok: true };
    }, 'browser'],

    ['DELETE', /^\/api\/sessions\/(\d+)$/, ({ params }) => {
      const { id } = mustGetSession(params[0]);
      claude.stop(id);
      store.deleteSession(id);
      return { ok: true };
    }, 'browser'],

    ['POST', /^\/api\/sessions\/(\d+)\/submit$/, async ({ req, params }) => {
      const { event, body = '', headSha, account } = await readJson(req);
      const session = mustGetSession(params[0]);
      const summary = String(body).trim();
      if (!EVENTS.includes(event)) throw new HttpError(400, `event must be one of ${EVENTS.join(', ')}`);
      if (event === 'REQUEST_CHANGES' && !summary) throw new HttpError(400, 'GitHub needs a summary when you request changes');
      if (submitting.has(session.id)) throw new HttpError(409, 'This review is already being submitted');
      submitting.add(session.id);
      try {
        // Both checks make sure you submit against the diff you were looking at.
        if (headSha !== session.headSha || (await github.headSha(session.ref)) !== session.headSha) {
          throw new HttpError(409, 'The PR has new commits. Refresh the diff, then check your comments again.');
        }
        const comments = store.listComments(session).filter((c) => c.status === 'approved' && !c.stale);
        if (event === 'COMMENT' && !comments.length && !summary) {
          throw new HttpError(400, 'Nothing to submit yet. Approve a comment or write a summary.');
        }
        const review = await github.submitReview(session.ref, { headSha, event, body: summary, comments, account });
        claude.stop(session.id);
        store.deleteSession(session.id);
        return { url: review.html_url, posted: comments.length };
      } finally {
        submitting.delete(session.id);
      }
    }, 'browser'],
  ];

  async function handle(req, res) {
    const host = req.headers.host ?? '';
    // Blocks DNS rebinding: other websites must not be able to drive a server that holds your GitHub login.
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) throw new HttpError(403, 'Open this app on localhost');
    const origin = `http://${host}`;
    const fromBrowser = req.headers.origin === origin;
    if (req.headers.origin && !fromBrowser) throw new HttpError(403, 'Cross-site requests are not allowed');

    const { pathname } = new URL(req.url, origin);
    for (const [method, pattern, handler, access] of routes) {
      const match = req.method === method && pattern.exec(pathname);
      if (!match) continue;
      if (access === 'browser' && !fromBrowser) {
        throw new HttpError(403, 'Only the person reviewing can do this, from the web page. Agents can only add drafts.');
      }
      return handler({ req, res, params: match.slice(1), origin, fromBrowser });
    }

    if (req.method === 'GET') {
      const page = pathname === '/' || /^\/review\/\d+$/.test(pathname);
      const type = page ? 'text/html' : STATIC[pathname];
      if (type) {
        res.setHeader('Content-Type', `${type}; charset=utf-8`);
        return readFile(new URL(page ? 'index.html' : `.${pathname}`, PUBLIC));
      }
    }
    throw new HttpError(404, 'Not found');
  }

  return createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await handle(req, res);
      if (Buffer.isBuffer(result)) return res.end(result);
      const isText = typeof result === 'string';
      res.setHeader('Content-Type', isText ? 'text/plain; charset=utf-8' : 'application/json');
      res.end(isText ? result : JSON.stringify(result));
    } catch (err) {
      if (!(err instanceof HttpError)) console.error(err);
      res.statusCode = err instanceof HttpError ? err.status : 500;
      res.setHeader('Content-Type', 'application/json');
      const message = err instanceof HttpError ? err.message : 'Something broke in the server. Check its terminal output.';
      res.end(JSON.stringify({ error: message, ...(err.details && { errors: err.details }) }));
    }
  });
}
