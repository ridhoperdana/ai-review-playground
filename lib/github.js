import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parsePatch } from './diff.js';

const run = promisify(execFile);

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function parsePullUrl(input) {
  const text = String(input ?? '').trim();
  const match =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(text) ??
    /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(text);
  if (!match) {
    throw new HttpError(400, 'That is not a GitHub PR link. It should look like https://github.com/owner/repo/pull/123');
  }
  return { owner: match[1], repo: match[2], number: Number(match[3]) };
}

async function findToken() {
  const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    return (await run('gh', ['auth', 'token'])).stdout.trim();
  } catch {
    throw new HttpError(401, 'No GitHub login found. Run `gh auth login`, or start the server with GITHUB_TOKEN set.');
  }
}

/** Tokens of every account the GitHub CLI is signed in to. Empty without the CLI. */
export async function findCliTokens() {
  // With these set, gh would report their account instead of the stored ones.
  const { GITHUB_TOKEN, GH_TOKEN, ...env } = process.env;
  const gh = (...args) => run('gh', ['auth', ...args, '--hostname', 'github.com'], { env });
  // It exits with 1 if any account has a problem, but still lists the others.
  const { stdout = '', stderr = '' } = await gh('status').catch((err) => err);
  const logins = [...`${stdout}\n${stderr}`.matchAll(/Logged in to github\.com account (\S+)/g)].map((m) => m[1]);
  const tokens = await Promise.all(logins.map((login) => gh('token', '--user', login).then((r) => r.stdout.trim(), () => null)));
  return tokens.filter(Boolean);
}

export function createGitHub({ baseUrl = 'https://api.github.com', getToken = findToken, getOtherTokens = findCliTokens } = {}) {
  async function request(method, path, { body, token } = {}) {
    token ??= await getToken();
    let res;
    try {
      res = await fetch(baseUrl + path, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'local-pr-review',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      const hint = method === 'POST' ? ' Check the PR before retrying, the review may have gone through.' : '';
      throw new HttpError(502, `Could not reach GitHub (${err.cause?.code ?? err.name}).${hint}`);
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (res.status === 404) {
      throw new HttpError(404, 'GitHub could not find that PR. Check the link, and that your GitHub login can access the repo.');
    }
    const extra = (data.errors ?? []).map((e) => (typeof e === 'string' ? e : e.message ?? `${e.field} ${e.code}`));
    throw new HttpError(res.status, `GitHub: ${[data.message ?? res.statusText, ...extra].join('. ')}`);
  }

  const pullPath = ({ owner, repo, number }) => `/repos/${owner}/${repo}/pulls/${number}`;

  /** Accounts you can post as, the default one first. Asks GitHub who owns each token, so a name can't be wrong. */
  async function findAccounts() {
    const tokens = [...new Set([await getToken(), ...(await getOtherTokens())])];
    const results = await Promise.allSettled(tokens.map((token) => request('GET', '/user', { token })));
    const accounts = new Map();
    results.forEach(({ value: user }, i) => {
      if (user && !accounts.has(user.login)) accounts.set(user.login, { login: user.login, email: user.email ?? null, token: tokens[i] });
    });
    if (!accounts.size) throw results[0].reason;
    return [...accounts.values()];
  }

  return {
    /** Without the tokens, which must not leave the server. */
    listAccounts: async () => (await findAccounts()).map(({ login, email }) => ({ login, email })),

    async headSha(ref) {
      return (await request('GET', pullPath(ref))).head.sha;
    },

    async loadPull(ref) {
      const pull = await request('GET', pullPath(ref));
      const files = [];
      // GitHub serves at most 3000 files per PR: 30 pages of 100.
      for (let page = 1; page <= 30; page++) {
        const batch = await request('GET', `${pullPath(ref)}/files?per_page=100&page=${page}`);
        files.push(...batch);
        if (batch.length < 100) break;
      }
      return {
        headSha: pull.head.sha,
        pr: {
          url: pull.html_url,
          title: pull.title,
          body: pull.body ?? '',
          author: pull.user?.login ?? 'ghost',
          state: pull.merged ? 'merged' : pull.draft && pull.state === 'open' ? 'draft' : pull.state,
          base: pull.base.ref,
          head: pull.head.ref,
          additions: pull.additions,
          deletions: pull.deletions,
          changedFiles: pull.changed_files,
        },
        files: files.map((f) => ({
          path: f.filename,
          previousPath: f.previous_filename ?? null,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          hunks: parsePatch(f.patch),
        })),
      };
    },

    /** A file's text at `sha`, or the listing if `path` is a folder. */
    async readFile(ref, path, sha) {
      const parts = String(path ?? '').split('/').filter((p) => p && p !== '.');
      // ".." would let the path climb out of this repo and into the rest of the GitHub API.
      if (parts.includes('..')) throw new HttpError(400, 'The path must not contain ".."');
      const url = `/repos/${ref.owner}/${ref.repo}/contents/${parts.map(encodeURIComponent).join('/')}?ref=${sha}`;
      let data;
      try {
        data = await request('GET', url);
      } catch (err) {
        if (err.status === 404) throw new HttpError(404, `There is no "${path}" in this repository`);
        throw err;
      }
      if (Array.isArray(data)) return { listing: data.map((e) => (e.type === 'dir' ? `${e.path}/` : e.path)) };
      if (data.encoding !== 'base64') throw new HttpError(422, `"${path}" is too large to read, or is not a file`);
      const text = Buffer.from(data.content, 'base64').toString('utf8');
      if (text.includes('\0')) throw new HttpError(422, `"${path}" is a binary file`);
      return { text };
    },

    /**
     * One request creates the review and all its comments, so it either all lands or none does.
     * `account` is the login to post as. Without it, the default account is used.
     */
    async submitReview(ref, { headSha, event, body, comments, account }) {
      let token;
      if (account !== undefined) {
        token = (await findAccounts()).find((a) => a.login === account)?.token;
        if (!token) throw new HttpError(400, `You are not signed in to GitHub as "${account}". Nothing was posted.`);
      }
      const review = {
        commit_id: headSha,
        event,
        ...(body && { body }),
        comments: comments.map((c) => ({
          path: c.path,
          body: c.body,
          side: c.side,
          line: c.line,
          ...(c.start_line !== c.line && { start_line: c.start_line, start_side: c.side }),
        })),
      };
      return request('POST', `${pullPath(ref)}/reviews`, { body: review, token });
    },
  };
}
