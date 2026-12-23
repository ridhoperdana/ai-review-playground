import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from './github.js';

// What the page offers. A bare name is Claude Code's alias for the latest model of that kind; the rest are exact versions.
const MODELS = [
  'fable', 'claude-fable-5-2', 'claude-fable-5',
  'opus', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5',
  'sonnet', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5',
  'haiku', 'claude-haiku-5-5',
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const NOT_READY = {
  missing: 'Claude Code was not found. Install it, or set CLAUDE_CODE_EXECUTABLE to its path.',
  'signed-out': 'Claude Code is signed out. Run `claude auth login` in a terminal.',
};

/**
 * PR text is untrusted, so Claude gets no shell, files or web: only the tools this app serves over MCP.
 * User settings stay on because they hold the default model and effort and, for some setups, the login.
 */
const runArgs = (mcpUrl, { model, effort }) => [
  '-p',
  '--output-format', 'json',
  '--tools', '',
  '--strict-mcp-config',
  '--mcp-config', JSON.stringify({ mcpServers: { review: { type: 'http', url: mcpUrl } } }),
  '--allowedTools', 'mcp__review__*',
  '--permission-mode', 'dontAsk',
  '--setting-sources', 'user',
  '--settings', '{"disableAllHooks":true}',
  '--disable-slash-commands',
  '--no-session-persistence',
  ...(model ? ['--model', model] : []),
  ...(effort ? ['--effort', effort] : []),
];

function childEnv() {
  const env = { ...process.env };
  // Set when this server was itself started from Claude Code. The new Claude is not part of that session.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_CHILD_SESSION;
  return env;
}

/** Runs a short command. Never rejects: `error` is set when it failed. */
const capture = (command, args) =>
  new Promise((resolve) => {
    try {
      execFile(command, args, { cwd: tmpdir(), env: childEnv(), timeout: 15_000 }, (error, stdout) => resolve({ error, stdout }));
    } catch (error) {
      resolve({ error, stdout: '' }); // some failures are thrown instead, such as a .cmd file on Windows
    }
  });

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Checks the model and effort picked on the page. Leaving one out means Claude Code's own default. */
export function checkChoice({ model = '', effort = '' }) {
  if (model !== '' && !MODELS.includes(model)) throw new HttpError(400, `model must be one of ${MODELS.join(', ')}`);
  if (effort !== '' && !EFFORTS.includes(effort)) throw new HttpError(400, `effort must be one of ${EFFORTS.join(', ')}`);
  return { model, effort };
}

/** Finds the installed Claude Code CLI and runs one review at a time per session. Runs live in memory only. */
export function createClaude({ command = process.env.CLAUDE_CODE_EXECUTABLE } = {}) {
  const candidates = command ? [command] : ['claude', join(homedir(), '.local/bin/claude')];
  const runs = new Map(); // session id -> its latest run
  let executable;

  async function check() {
    let failure;
    for (const candidate of candidates) {
      const version = await capture(candidate, ['--version']);
      if (version.error) {
        if (version.error.code !== 'ENOENT') failure ??= version.error;
        continue;
      }
      executable = candidate;
      // Exits with 1 when signed out, but still prints JSON. If it prints anything else, let the run find out.
      const auth = parseJson((await capture(candidate, ['auth', 'status'])).stdout);
      return { status: auth?.loggedIn === false ? 'signed-out' : 'ready', version: version.stdout.trim().split(' ')[0] };
    }
    if (failure) return { status: 'broken', problem: `Claude Code was found but could not start: ${failure.message.trim()}` };
    return { status: 'missing' };
  }

  function finish(run, state, details) {
    if (run.state !== 'running') return;
    Object.assign(run, { state, activity: null }, details);
  }

  const agent = {
    async check() {
      const found = await check();
      return { problem: NOT_READY[found.status] ?? null, models: MODELS, efforts: EFFORTS, ...found };
    },

    async mustBeReady() {
      const { problem } = await agent.check();
      if (problem) throw new HttpError(409, problem);
    },

    /** Call mustBeReady() first. `mcpUrl` gets the run's token appended. */
    start({ sessionId, headSha, prompt, mcpUrl, choice }) {
      if (runs.get(sessionId)?.state === 'running') throw new HttpError(409, 'Claude is already reviewing this PR');
      const token = randomUUID();
      const env = childEnv();
      if (choice.effort) delete env.CLAUDE_CODE_EFFORT_LEVEL; // it would win over --effort
      const child = spawn(executable, runArgs(mcpUrl + token, choice), { cwd: tmpdir(), env });
      const run = { token, child, sessionId, headSha, state: 'running', activity: 'Reading the diff', added: 0, connected: false };
      runs.set(sessionId, run);

      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text));
      child.stderr.setEncoding('utf8').on('data', (text) => (stderr = (stderr + text).slice(-2000)));
      child.stdin.on('error', () => {}); // it exited before reading the prompt; 'close' reports why
      child.stdin.end(prompt);
      child.on('error', (err) => finish(run, 'failed', { message: `Could not start Claude Code: ${err.message}` }));
      child.on('close', (code) => {
        const output = parseJson(stdout);
        const result = Array.isArray(output) ? output.findLast((e) => e.type === 'result') : output; // an array in verbose mode
        const text = result?.result || result?.errors?.join('\n') || '';
        if (code !== 0 || !result || result.is_error) {
          finish(run, 'failed', { message: text || stderr.trim() || `Claude Code stopped unexpectedly (exit code ${code})` });
        } else if (!run.connected) {
          finish(run, 'failed', { message: 'Claude Code could not connect back to this app, so it could not add drafts.' });
        } else {
          finish(run, 'done', { message: text });
        }
      });
    },

    stop(sessionId, message = '') {
      const run = runs.get(sessionId);
      if (run?.state !== 'running') return;
      finish(run, 'stopped', { message });
      run.child.kill();
    },

    stopAll() {
      for (const id of runs.keys()) agent.stop(id);
    },

    /** The running review that owns this token. Finished and stopped runs can no longer add drafts. */
    runByToken: (token) => [...runs.values()].find((r) => r.token === token && r.state === 'running'),

    /** What the page shows, or null if Claude has not reviewed this session since the server started. */
    status(sessionId) {
      const run = runs.get(sessionId);
      return run ? { state: run.state, activity: run.activity, added: run.added, message: run.message ?? '' } : null;
    },

    /** Stops a review whose diff was replaced, since its line numbers may now point at other code. */
    diffChanged(sessionId, headSha) {
      if (runs.get(sessionId)?.headSha !== headSha) {
        agent.stop(sessionId, 'The PR has new commits, so the review was stopped. Start it again to review the new diff.');
      }
    },
  };
  return agent;
}
