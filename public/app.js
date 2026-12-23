const app = document.getElementById('app');
const LARGE_FILE_ROWS = 600;

// ---------- helpers ----------

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el && key !== 'list') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body && { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('Lost the local server. Is it still running?');
  }
  const isJson = res.headers.get('content-type')?.includes('json');
  const data = isJson ? await res.json() : await res.text();
  if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), { status: res.status });
  return data;
}

let toastTimer;
function toast(message, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.className = isError ? 'show error' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), isError ? 7000 : 3000);
}

/** Runs an async action with its button disabled, and shows any failure. Returns true on success. */
async function attempt(button, fn) {
  if (button) button.disabled = true;
  try {
    await fn();
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Shows code fences and `inline code`. Everything else stays as typed; GitHub does the real rendering. */
function renderBody(text) {
  const parts = text.split(/^```([^\n]*)\n([\s\S]*?)^```[^\S\n]*$/m);
  const out = [];
  for (let i = 0; i < parts.length; i += 3) {
    const prose = parts[i].trim();
    if (prose) {
      out.push(h('p', {}, prose.split(/(`[^`\n]+`)/).map((s) => (/^`[^`]+`$/.test(s) ? h('code', {}, s.slice(1, -1)) : s))));
    }
    if (i + 2 < parts.length) {
      const lang = parts[i + 1].trim();
      out.push(h('pre', {}, lang === 'suggestion' && h('span', { className: 'fence-label' }, 'Suggested change'), h('code', {}, parts[i + 2].replace(/\n$/, ''))));
    }
  }
  return out;
}

/** Browsers can block storage. Then choices still work, but are not remembered. */
const remembered = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* not remembered */ } },
};

// ---------- syntax highlighting ----------

function languageOf(path) {
  const name = path.split('/').pop().toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : name;
  return window.hljs?.getLanguage(ext) ? ext : null;
}

/** Highlights joined lines, then splits the HTML per line, reopening spans that cross a line break. */
function highlightLines(lines, language) {
  const html = window.hljs.highlight(lines.join('\n'), { language, ignoreIllegals: true }).value;
  const out = [''];
  const open = [];
  for (const [token] of html.matchAll(/<span[^>]*>|<\/span>|\n|[^<\n]+/g)) {
    if (token === '\n') {
      out[out.length - 1] += '</span>'.repeat(open.length);
      out.push(open.join(''));
      continue;
    }
    if (token === '</span>') open.pop();
    else if (token[0] === '<') open.push(token);
    out[out.length - 1] += token;
  }
  return out;
}

function highlightHunk(hunk, language) {
  const html = new Map();
  if (!language) return html;
  for (const skip of ['add', 'del']) {
    const rows = hunk.rows.filter((r) => r.type !== skip);
    highlightLines(rows.map((r) => r.text), language).forEach((line, i) => html.set(rows[i], line));
  }
  return html;
}

// ---------- home ----------

/** Who reviews: 'claude' runs inside this app, 'external' is any agent you paste the prompt into. */
let reviewer = remembered.get('reviewer') === 'external' ? 'external' : 'claude';

async function renderHome(notice) {
  document.title = 'AI review playground';
  const input = h('input', {
    id: 'pr-url', type: 'text', required: true, autocomplete: 'off',
    placeholder: 'https://github.com/owner/repo/pull/123',
  });
  const button = h('button', { className: 'primary', type: 'submit' }, 'Open PR');
  const list = h('section', { className: 'sessions' });
  const reviewerSelect = h('select', {
    id: 'reviewer',
    onchange: (e) => { reviewer = e.target.value; remembered.set('reviewer', reviewer); },
  },
  h('option', { value: 'claude' }, 'Claude Code, directly in this app'),
  h('option', { value: 'external' }, 'External agent, using a copied prompt'));
  reviewerSelect.value = reviewer;

  const form = h('form', {
    className: 'open-form',
    onsubmit: (e) => {
      e.preventDefault();
      button.textContent = 'Loading…';
      attempt(button, async () => navigate(`/review/${(await api('POST', '/sessions', { url: input.value })).id}`)).then(
        () => (button.textContent = 'Open PR'),
      );
    },
  }, h('label', { htmlFor: 'pr-url' }, 'GitHub pull request link'), h('div', { className: 'open-row' }, input, button),
  h('div', { className: 'reviewer-row' }, h('label', { htmlFor: 'reviewer' }, 'Review with'), reviewerSelect));

  app.replaceChildren(
    h('main', { className: 'home' },
      h('h1', {}, 'AI review playground'),
      h('p', { className: 'lede' }, 'Agents draft comments here. You decide which ones reach GitHub.'),
      notice && h('p', { className: 'notice' }, notice.text, ' ', h('a', { href: notice.url, target: '_blank', rel: 'noopener' }, 'View it on GitHub')),
      form, list),
  );
  input.focus();

  await attempt(null, async () => {
    const sessions = await api('GET', '/sessions');
    if (!sessions.length) return;
    list.replaceChildren(
      h('h2', {}, 'Open reviews'),
      h('ul', {}, sessions.map((s) =>
        h('li', {},
          h('a', { href: `/review/${s.id}`, onclick: linkClick },
            h('strong', {}, s.title),
            h('span', { className: 'muted' }, `${s.owner}/${s.repo} #${s.number}`)),
          s.pending > 0 && h('span', { className: 'tag pending' }, `${s.pending} to review`),
          s.approved > 0 && h('span', { className: 'tag approved' }, `${s.approved} approved`),
          h('button', {
            className: 'quiet', 'aria-label': `Delete review of ${s.title}`,
            onclick: (e) => {
              const drafts = s.pending + s.approved;
              if (drafts && !confirm(`Delete this review and its ${plural(drafts, 'comment')}? Nothing is sent to GitHub.`)) return;
              attempt(e.target, async () => { await api('DELETE', `/sessions/${s.id}`); renderHome(); });
            },
          }, 'Delete')))),
    );
  });
}

// ---------- review ----------

let review = null; // state of the open review page; null on the home page

async function renderReview(id) {
  app.replaceChildren(h('p', { className: 'loading' }, 'Loading review…'));
  let session;
  try {
    session = await api('GET', `/sessions/${id}`);
  } catch (err) {
    toast(err.message, true);
    return navigate('/', true);
  }
  const { pr, files, ref } = session;
  document.title = `${pr.title} · #${ref.number}`;

  review = {
    id, session, comments: session.comments,
    files: new Map(), // path -> { file, index, section, body, rows, navCount }
    cards: new Map(), // comment id -> { el, json, editing }
    currentId: null,
  };

  const status = h('div', { className: 'triage-status' });
  const nextButton = h('button', { onclick: () => step(1) }, 'Next draft', h('kbd', {}, 'n'));
  const submitButton = h('button', { className: 'primary', onclick: openSubmit }, 'Submit to GitHub');
  const claudeButton = h('button', { onclick: toggleClaude, disabled: true }, 'Review with Claude');
  const claudeOptions = createClaudeOptions();
  const claudeControls = h('div', { className: 'split' }, claudeButton, claudeOptions.button, claudeOptions.menu);
  const copyButton = h('button', { onclick: copyPrompt, hidden: reviewer !== 'external' }, 'Copy prompt');
  const claudePanel = h('div', { className: 'claude', role: 'status' });
  Object.assign(review, { claudeButton, claudeOptions, claudeControls, claudePanel, status, nextButton, submitButton, lost: h('section', { className: 'lost', hidden: true }) });

  const nav = h('nav', { className: 'files', 'aria-label': 'Changed files' }, h('h2', {}, plural(files.length, 'file')));
  const diffs = h('div', { className: 'diffs' });
  files.forEach((file, index) => {
    const entry = createFile(file, index);
    review.files.set(file.path, entry);
    diffs.append(entry.section);
    nav.append(entry.navLink);
  });

  app.replaceChildren(
    h('header', { className: 'topbar' },
      h('a', { href: '/', className: 'back', onclick: linkClick, 'aria-label': 'All reviews' }, '←'),
      h('div', { className: 'topbar-title' },
        h('strong', {}, pr.title),
        h('a', { href: pr.url, target: '_blank', rel: 'noopener', className: 'muted' }, `${ref.owner}/${ref.repo} #${ref.number}`)),
      status,
      h('div', { className: 'actions' },
        copyButton, claudeControls, nextButton, submitButton)),
    h('div', { className: 'layout' },
      nav,
      h('main', {},
        h('section', { className: 'summary' },
          h('p', { className: 'meta' },
            h('span', { className: `state ${pr.state}` }, pr.state),
            h('span', {}, `${pr.author} wants to merge `, h('code', {}, pr.head), ' into ', h('code', {}, pr.base)),
            h('span', { className: 'stat' }, h('span', { className: 'plus' }, `+${pr.additions}`), ' ', h('span', { className: 'minus' }, `−${pr.deletions}`)),
            h('button', { className: 'quiet', onclick: refreshDiff }, 'Refresh diff')),
          pr.body.trim() && h('details', {}, h('summary', {}, 'Description'), h('div', { className: 'prose' }, renderBody(pr.body))),
          pr.changedFiles > files.length && h('p', { className: 'notice warn' }, `GitHub only returned ${files.length} of the ${pr.changedFiles} changed files. The rest can't be reviewed here.`)),
        claudePanel, review.lost, diffs)),
  );
  syncComments();
  drawClaude();
  if (reviewer === 'claude') connectClaude();
  attempt(null, pull); // a review may already be running
}

function createFile(file, index) {
  const rowCount = file.hunks.reduce((n, hunk) => n + hunk.rows.length, 0);
  const body = h('div', { className: 'file-body' });
  const toggle = h('button', {
    className: 'file-toggle', 'aria-expanded': 'true',
    onclick: () => setOpen(entry, body.hidden),
  }, h('span', { className: 'chevron', 'aria-hidden': 'true' }), h('span', { className: 'file-path' }, file.previousPath && h('span', { className: 'muted' }, `${file.previousPath} → `), file.path));
  const section = h('section', { className: 'file', id: `file-${index}` },
    h('header', {}, toggle,
      file.status !== 'modified' && h('span', { className: 'muted' }, file.status),
      h('span', { className: 'stat' }, h('span', { className: 'plus' }, `+${file.additions}`), ' ', h('span', { className: 'minus' }, `−${file.deletions}`))),
    body);

  const slash = file.path.lastIndexOf('/') + 1;
  const navCount = h('span', { className: 'nav-count' });
  const navLink = h('a', {
    href: `#file-${index}`, title: file.path,
    onclick: (e) => { e.preventDefault(); setOpen(entry, true); section.scrollIntoView(); },
  }, h('span', { className: 'nav-path' }, h('span', { className: 'nav-dir' }, file.path.slice(0, slash)), h('span', { className: 'nav-name' }, file.path.slice(slash))), navCount);

  const entry = { file, index, section, body, toggle, navLink, navCount, rows: null };
  setOpen(entry, rowCount <= LARGE_FILE_ROWS && file.status !== 'removed');
  return entry;
}

/** Rows are only built the first time a file is opened, which keeps huge PRs fast. */
function setOpen(entry, open) {
  if (open && !entry.rows) buildRows(entry);
  entry.body.hidden = !open;
  entry.toggle.setAttribute('aria-expanded', String(open));
}

function buildRows(entry) {
  const { file, body } = entry;
  entry.rows = new Map(); // "RIGHT:12" -> <tr>
  if (!file.hunks.length) {
    body.append(h('p', { className: 'empty' }, file.status === 'renamed' ? 'Renamed without changes.' : 'GitHub has no text diff for this file (it is binary, empty or too large).'));
    return;
  }
  const language = languageOf(file.path);
  const table = h('table', { onclick: (e) => onLineClick(e, entry) },
    h('colgroup', {}, h('col', { className: 'num-col' }), h('col', { className: 'num-col' }), h('col')));
  for (const hunk of file.hunks) {
    const html = highlightHunk(hunk, language);
    const tbody = h('tbody', {}, h('tr', { className: 'hunk' }, h('td', { colSpan: 3 }, hunk.header)));
    for (const r of hunk.rows) {
      const code = h('span', { className: 'code' });
      if (html.has(r)) code.innerHTML = html.get(r); // hljs escapes its input
      else code.textContent = r.text;
      const side = r.type === 'del' ? 'LEFT' : 'RIGHT';
      const tr = h('tr', { className: `line ${r.type}` },
        h('td', { className: 'num' }, r.old ?? ''),
        h('td', { className: 'num' }, r.new ?? ''),
        h('td', { className: 'code-cell' },
          h('button', { className: 'add', tabIndex: -1, 'aria-label': `Comment on line ${r.new ?? r.old}` }, '+'), code));
      tr.dataset.side = side;
      tr.dataset.line = r.new ?? r.old;
      if (r.old !== null) entry.rows.set(`LEFT:${r.old}`, tr);
      if (r.new !== null) entry.rows.set(`RIGHT:${r.new}`, tr);
      tbody.append(tr);
    }
    table.append(tbody);
  }
  body.append(table);
}

/** Puts a note row below a code row, after any notes already there. */
function insertNote(row, note) {
  let after = row;
  while (after.nextElementSibling?.classList.contains('note')) after = after.nextElementSibling;
  after.after(note);
}

// ---------- writing a comment ----------

function editor({ value = '', placeholder, saveLabel, onsave, oncancel }) {
  const textarea = h('textarea', { defaultValue: value, placeholder, rows: 4, 'aria-label': 'Comment' });
  const save = h('button', { className: 'primary', onclick: () => submit() }, saveLabel);
  const submit = () => {
    if (!textarea.value.trim()) return textarea.focus();
    attempt(save, () => onsave(textarea.value));
  };
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (!save.disabled) submit(); }
    if (e.key === 'Escape' && (textarea.value === value || confirm('Discard what you wrote?'))) oncancel();
  });
  return { el: h('div', { className: 'editor' }, textarea, h('div', { className: 'card-actions' }, save, h('button', { onclick: oncancel }, 'Cancel'))), textarea };
}

let composer = null; // the most recently opened new-comment box, which shift-click extends

function onLineClick(e, entry) {
  if (!e.target.closest('.num, .add')) return;
  const row = e.target.closest('tr.line');
  if (!row) return;
  const { side } = row.dataset;
  const line = Number(row.dataset.line);

  if (e.shiftKey && composer?.el.isConnected && composer.tbody === row.parentElement && composer.side === side) {
    getSelection()?.removeAllRanges();
    return composer.setRange(Math.min(composer.anchor, line), Math.max(composer.anchor, line));
  }
  openComposer(entry, row, side, line);
}

function openComposer(entry, row, side, line) {
  const label = h('span', { className: 'where' });
  const own = { side, anchor: line, tbody: row.parentElement };
  let start = line;
  let end = line;
  const close = () => { own.el.remove(); markRange(entry, side, start, end, 'selected', false); };
  const { el, textarea } = editor({
    placeholder: 'Write a comment…',
    saveLabel: 'Add comment',
    oncancel: close,
    onsave: async (body) => {
      await api('POST', `/sessions/${review.id}/comments`, { path: entry.file.path, side, start_line: start, line: end, body });
      close();
      await pull();
    },
  });
  own.setRange = (from, to) => {
    markRange(entry, side, start, end, 'selected', false);
    [start, end] = [from, to];
    markRange(entry, side, start, end, 'selected', true);
    label.textContent = start === end ? `Line ${end}` : `Lines ${start}–${end}`;
    insertNote(entry.rows.get(`${side}:${end}`), own.el);
    textarea.focus({ preventScroll: true });
  };
  own.el = h('tr', { className: 'note composer' }, h('td', { colSpan: 3 },
    h('article', { className: 'card' },
      h('div', { className: 'card-head' }, h('strong', {}, 'New comment'), label, h('span', { className: 'muted hint' }, 'Shift-click another line number to cover a range')), el)));
  own.setRange(line, line);
  composer = own;
}

function markRange(entry, side, start, end, className, on) {
  for (let n = start; n <= end; n++) entry.rows?.get(`${side}:${n}`)?.classList.toggle(className, on);
}

// ---------- comments ----------

let latestPull = 0;

/** Fetches comments and redraws what changed. Boxes you are typing in are left alone. */
async function pull() {
  const target = review;
  if (!target) return;
  const ticket = ++latestPull;
  const data = await api('GET', `/sessions/${target.id}/comments`);
  if (review !== target || ticket !== latestPull) return; // a newer request has fresher data
  target.run = data.claude;
  drawClaude();
  if (data.headSha !== target.session.headSha) {
    // Something else refreshed the diff. Reload unless that would lose text.
    if (!hasUnsavedText()) return renderReview(target.id);
    return toast('The diff was refreshed. Save or cancel what you are writing to see the new version.', true);
  }
  target.comments = data.comments;
  syncComments();
}

function syncComments() {
  const { comments, cards, files, lost } = review;
  const seen = new Set(comments.map((c) => c.id));
  for (const [id, card] of cards) {
    if (!seen.has(id)) { card.el.remove(); cards.delete(id); }
  }

  for (const comment of comments) {
    const old = cards.get(comment.id);
    const json = JSON.stringify(comment);
    if (old && (old.editing || old.json === json)) continue;
    const card = { json, editing: false };
    drawCard(card, comment);
    if (old) old.el.replaceWith(card.el);
    else if (comment.stale) lost.append(card.el);
    else {
      const entry = files.get(comment.path);
      setOpen(entry, true);
      insertNote(entry.rows.get(`${comment.side}:${comment.line}`), card.el);
    }
    cards.set(comment.id, card);
  }

  lost.hidden = !comments.some((c) => c.stale);
  if (!lost.hidden && !lost.querySelector('h2')) {
    lost.prepend(h('h2', {}, 'Comments on code that has changed'), h('p', { className: 'muted' }, 'New commits removed or rewrote these lines, so these comments can\'t be posted. Add them again on the new code if they still apply.'));
  }

  const count = (status) => comments.filter((c) => c.status === status).length;
  const [pending, approved] = [count('pending'), count('approved')];
  review.status.replaceChildren(
    h('span', { className: `tag ${pending ? 'pending' : ''}` }, `${pending} to review`),
    h('span', { className: `tag ${approved ? 'approved' : ''}` }, `${approved} approved`));
  review.nextButton.disabled = pending === 0;

  for (const entry of files.values()) {
    const mine = comments.filter((c) => c.path === entry.file.path && c.status !== 'rejected');
    entry.navCount.textContent = mine.length || '';
    entry.navCount.classList.toggle('pending', mine.some((c) => c.status === 'pending'));
  }
  if (review.currentId !== null) setCurrent(review.currentId, false);
}

function drawCard(card, comment) {
  const { id, author, status, stale } = comment;
  const lines = comment.start_line === comment.line ? `Line ${comment.line}` : `Lines ${comment.start_line}–${comment.line}`;
  const where = h('span', { className: 'where' }, stale ? comment.path : lines, comment.side === 'LEFT' && !stale && ' (removed)');
  const labels = { pending: 'To review', approved: 'Approved', rejected: 'Rejected' };

  const body = h('div', { className: 'card-body prose' }, renderBody(comment.body));
  const edit = () => {
    if (card.editing) return;
    card.editing = true;
    const { el, textarea } = editor({
      value: comment.body,
      saveLabel: status === 'approved' ? 'Save' : 'Save and approve',
      oncancel: () => { card.editing = false; card.json = null; syncComments(); },
      onsave: async (text) => {
        await api('PATCH', `/sessions/${review.id}/comments/${id}`, { body: text, status: 'approved' });
        card.editing = false;
        await pull();
      },
    });
    body.replaceWith(el);
    actions.remove();
    textarea.focus();
  };
  card.edit = !stale && status !== 'rejected' ? edit : null;

  const button = (label, key, onclick, className) => h('button', { onclick, className }, label, key && h('kbd', {}, key));
  const actions = h('div', { className: 'card-actions' },
    status === 'pending' && !stale && button('Approve', 'a', (e) => decide(id, 'approved', e.currentTarget), 'approve'),
    status === 'pending' && button('Reject', 'x', (e) => decide(id, 'rejected', e.currentTarget)),
    card.edit && button('Edit', 'e', edit),
    status === 'approved' && author && button('Undo approval', null, (e) => decide(id, 'pending', e.currentTarget)),
    status === 'rejected' && button('Restore', null, (e) => decide(id, 'pending', e.currentTarget)),
    !author && button('Delete', null, (e) => {
      if (confirm('Delete this comment?')) attempt(e.currentTarget, async () => { await api('DELETE', `/sessions/${review.id}/comments/${id}`); await pull(); });
    }));

  const article = h('article', { className: `card ${status}${id === review.currentId ? ' current' : ''}`, onclick: () => setCurrent(id, false) },
    h('div', { className: 'card-head' }, h('strong', {}, author ?? 'You'), where, h('span', { className: `tag ${status}` }, labels[status])),
    stale && h('pre', {}, h('code', {}, comment.snippet)),
    body, actions);
  card.el = stale ? article : h('tr', { className: 'note' }, h('td', { colSpan: 3 }, article));
  card.article = article;
}

async function decide(id, status, button) {
  await attempt(button, async () => {
    const wasPending = review.comments.find((c) => c.id === id)?.status === 'pending';
    await api('PATCH', `/sessions/${review.id}/comments/${id}`, { status });
    await pull();
    if (wasPending && review.currentId === id) step(1, true);
  });
}

function inReadingOrder(comments) {
  const index = (c) => (c.stale ? -1 : review.files.get(c.path).index);
  // Compare by screen position within a file, since old and new line numbers don't line up.
  return [...comments].sort((a, b) => index(a) - index(b) ||
    (review.cards.get(a.id).el.compareDocumentPosition(review.cards.get(b.id).el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
}

/** Moves to the next (or previous) comment that still needs a decision, wrapping around. */
function step(direction, quiet = false) {
  const ordered = inReadingOrder(review.comments);
  const from = ordered.findIndex((c) => c.id === review.currentId);
  const start = from === -1 && direction === -1 ? 0 : from;
  for (let i = 1; i <= ordered.length; i++) {
    const c = ordered[(((start + i * direction) % ordered.length) + ordered.length) % ordered.length];
    if (c.status === 'pending') return setCurrent(c.id, true);
  }
  if (!quiet) toast('No drafts left to review');
}

function setCurrent(id, scroll) {
  const { cards, comments, files } = review;
  document.querySelectorAll('.card.current').forEach((el) => el.classList.remove('current'));
  document.querySelectorAll('.line.in-range').forEach((el) => el.classList.remove('in-range'));
  const comment = comments.find((c) => c.id === id);
  review.currentId = comment ? id : null;
  if (!comment) return;
  cards.get(id).article.classList.add('current');
  if (!comment.stale) {
    const entry = files.get(comment.path);
    markRange(entry, comment.side, comment.start_line, comment.line, 'in-range', true);
    if (scroll) setOpen(entry, true);
  }
  if (scroll) cards.get(id).article.scrollIntoView({ block: 'center' });
}

const hasUnsavedText = () => [...document.querySelectorAll('.editor textarea')].some((t) => t.value !== t.defaultValue && t.value.trim());

// ---------- header actions ----------

const capitalize = (text) => text[0].toUpperCase() + text.slice(1);
const effortName = (effort) => (effort === 'xhigh' ? 'Extra high' : capitalize(effort));

/** 'claude-opus-5-6' -> 'Opus 5.6', and the alias 'opus' -> 'Opus (latest)'. */
function modelName(model) {
  const [kind, ...version] = model.replace(/^claude-/, '').split('-');
  return `${capitalize(kind)} ${version.join('.') || '(latest)'}`;
}

/** The menu next to "Review with Claude". Choices are remembered in this browser; '' leaves it to Claude Code. */
function createClaudeOptions() {
  const select = (name) => h('select', {
    id: `claude-${name}`,
    onchange: (e) => { remembered.set(`claude-${name}`, e.target.value); label(); },
  }, h('option', { value: '' }, 'Default'));
  const model = select('model');
  const effort = select('effort');
  const button = h('button', { popovertarget: 'claude-options', disabled: true });
  const menu = h('div', {
    id: 'claude-options', className: 'menu', popover: 'auto',
    onbeforetoggle: (e) => {
      if (e.newState !== 'open') return;
      const { bottom, right } = button.getBoundingClientRect();
      menu.style.top = `${bottom + 6}px`;
      menu.style.right = `${Math.max(8, document.documentElement.clientWidth - right)}px`;
    },
  },
  h('label', { htmlFor: model.id }, 'Model'), model,
  h('label', { htmlFor: effort.id }, 'Reasoning'), effort,
  h('p', { className: 'muted' }, 'Default uses your Claude Code settings.'));

  function label() {
    const chosen = [model, effort].filter((s) => s.value).map((s) => s.selectedOptions[0].text).join(' · ') || 'Default';
    button.replaceChildren(chosen, h('span', { className: 'chevron' }));
    button.setAttribute('aria-label', `Model and reasoning: ${chosen}`);
  }
  label();

  return {
    button, menu,
    choice: () => ({ model: model.value, effort: effort.value }),
    fill({ models = [], efforts = [] }) {
      for (const [el, values, name] of [[model, models, modelName], [effort, efforts, effortName]]) {
        if (el.options.length > 1) continue;
        el.append(...values.map((value) => h('option', { value }, name(value))));
        const saved = remembered.get(el.id);
        if (values.includes(saved)) el.value = saved;
      }
      label();
    },
  };
}

async function copyPrompt(e) {
  const { id } = review;
  await attempt(e.currentTarget, async () => {
    const text = await api('GET', `/sessions/${id}/prompt`);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      throw new Error(`The browser blocked copying. Open /api/sessions/${id}/prompt to copy it yourself.`);
    }
    toast('Prompt copied. Paste it into your agent.');
  });
}

/** Looks for the installed Claude Code CLI, so the page can say whether it is ready. */
async function connectClaude() {
  const target = review;
  try {
    target.claude = await api('GET', '/claude');
  } catch (err) {
    target.claude = { problem: err.message };
  }
  target.claudeOptions.fill(target.claude);
  if (review === target) drawClaude();
}

function drawClaude() {
  const { claude, run, claudeBusy, claudeButton, claudeOptions, claudeControls, claudePanel } = review;
  const running = run?.state === 'running';
  const external = reviewer === 'external' && !running; // a Claude review that is still running can always be stopped
  claudeControls.hidden = external;
  claudeButton.textContent = running ? 'Stop Claude' : 'Review with Claude';
  claudeButton.disabled = Boolean(claudeBusy || (!running && (!claude || claude.problem)));
  claudeOptions.button.disabled = running || claudeButton.disabled;
  if (claudeOptions.button.disabled) claudeOptions.menu.hidePopover();

  const drafts = run && plural(run.added, 'draft');
  let kind = 'ready';
  let text = `Claude Code ${claude?.version ?? ''} connected`;
  if (running) [kind, text] = ['running', `Claude is reviewing, ${drafts} so far. ${run.activity}…`];
  else if (external) [kind, text] = ['', 'Copy the prompt into any agent that can run `curl` on this machine. Its drafts show up here.'];
  else if (!claude) [kind, text] = ['', 'Connecting to Claude Code…'];
  else if (claude.problem) [kind, text] = ['failed', claude.problem];
  else if (run?.state === 'done') text = `Claude finished and added ${drafts}. ${run.message}`;
  else if (run?.state === 'stopped') [kind, text] = ['', `Claude was stopped after adding ${drafts}. ${run.message}`];
  else if (run?.state === 'failed') [kind, text] = ['failed', `Claude could not finish. ${run.message}`];
  claudePanel.className = `claude ${kind}`;
  if (review.claudeText === text) return; // so screen readers only announce changes
  review.claudeText = text;
  claudePanel.replaceChildren(h('div', { className: 'prose' }, renderBody(text)));
}

async function toggleClaude() {
  const target = review;
  target.claudeBusy = true; // polling redraws the button, so disabling it here is not enough
  drawClaude();
  await attempt(null, async () => {
    const path = `/sessions/${target.id}/claude`;
    if (target.run?.state === 'running') await api('DELETE', path);
    else await api('POST', path, target.claudeOptions.choice());
    await pull();
  });
  target.claudeBusy = false;
  if (review === target) drawClaude();
}

async function refreshDiff(e) {
  if (hasUnsavedText() && !confirm('Refreshing discards the comment you are writing. Continue?')) return;
  const { id, session } = review;
  const button = e?.currentTarget;
  if (button) button.textContent = 'Refreshing…';
  await attempt(button, async () => {
    await api('POST', '/sessions', { url: session.pr.url });
    await renderReview(id);
    toast(review.session.headSha === session.headSha ? 'Already up to date' : 'Diff refreshed');
  });
  if (button) button.textContent = 'Refresh diff';
}

function openSubmit() {
  if (hasUnsavedText()) return toast('Save or cancel the comment you are writing first.', true);
  const { id, session, comments } = review;
  const pending = comments.filter((c) => c.status === 'pending').length;
  const approved = comments.filter((c) => c.status === 'approved').length;
  const option = (value, label, hint) => h('label', { className: 'option' },
    h('input', { type: 'radio', name: 'event', value, checked: value === 'COMMENT' }),
    h('span', {}, h('strong', {}, label), h('span', { className: 'muted' }, hint)));
  const summary = h('textarea', { id: 'summary', rows: 4 });
  const error = h('p', { className: 'form-error', role: 'alert' });
  const submit = h('button', { className: 'primary', type: 'submit', disabled: true }, approved ? `Submit ${plural(approved, 'comment')}` : 'Submit review');
  const account = h('select', {
    id: 'account', disabled: true,
    onchange: () => { remembered.set('account', account.value); syncVerdicts(); },
  }, h('option', { value: '' }, 'Loading your accounts…'));
  const ownPr = h('p', { className: 'muted', hidden: true }, 'This account opened the PR, so GitHub only allows comments.');

  const syncVerdicts = () => {
    const isMine = account.value === session.pr.author;
    ownPr.hidden = !isMine;
    for (const radio of dialog.querySelectorAll('[name="event"]')) {
      radio.disabled = isMine && radio.value !== 'COMMENT';
      if (isMine) radio.checked = radio.value === 'COMMENT';
    }
  };

  const loadAccounts = async () => {
    try {
      const accounts = await api('GET', '/accounts');
      account.replaceChildren(...accounts.map(({ login, email }) => h('option', { value: login }, email ? `${login} (${email})` : login)));
      const last = remembered.get('account');
      if (accounts.some((a) => a.login === last)) account.value = last;
      account.disabled = submit.disabled = false;
      syncVerdicts();
    } catch (err) {
      account.replaceChildren(h('option', { value: '' }, 'No account available'));
      error.textContent = err.message;
    }
  };

  const dialog = h('dialog', { onclose: () => dialog.remove() },
    h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        const event = new FormData(e.target).get('event');
        error.textContent = '';
        submit.disabled = true;
        try {
          const result = await api('POST', `/sessions/${id}/submit`, { event, body: summary.value, headSha: session.headSha, account: account.value });
          dialog.close();
          navigate('/', true, { text: `Review submitted with ${plural(result.posted, 'comment')}.`, url: result.url });
        } catch (err) {
          error.textContent = err.message;
          submit.disabled = false;
        }
      },
    },
    h('h2', {}, 'Submit to GitHub'),
    h('p', {}, `${plural(approved, 'approved comment')} will be posted to ${session.ref.owner}/${session.ref.repo} #${session.ref.number}.`),
    review.run?.state === 'running' && h('p', { className: 'notice warn' }, 'Claude is still reviewing. Submitting stops it.'),
    pending > 0 && h('p', { className: 'notice warn' }, `${plural(pending, 'draft')} you haven't decided on will not be posted, and will be deleted with this session.`),
    h('label', { htmlFor: 'account' }, 'Post as'), account,
    h('label', { htmlFor: 'summary' }, 'Summary (optional unless you request changes)'), summary,
    h('fieldset', {}, h('legend', {}, 'Verdict'),
      option('COMMENT', 'Comment', 'Feedback only'),
      option('APPROVE', 'Approve', 'Ready to merge'),
      option('REQUEST_CHANGES', 'Request changes', 'Must be fixed before merging')),
    ownPr,
    error,
    h('div', { className: 'card-actions' }, submit, h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'))));
  document.body.append(dialog);
  dialog.showModal();
  summary.focus();
  loadAccounts();
}

// ---------- navigation and wiring ----------

function route(notice) {
  review = null;
  composer = null;
  scrollTo(0, 0);
  const match = /^\/review\/(\d+)$/.exec(location.pathname);
  return match ? renderReview(Number(match[1])) : renderHome(notice);
}

function navigate(path, replace = false, notice) {
  history[replace ? 'replaceState' : 'pushState'](null, '', path);
  return route(notice);
}

function linkClick(e) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
  e.preventDefault();
  if (hasUnsavedText() && !confirm('Leave and lose the comment you are writing?')) return;
  navigate(e.currentTarget.getAttribute('href'));
}

addEventListener('popstate', () => route());
addEventListener('beforeunload', (e) => { if (hasUnsavedText()) e.preventDefault(); });

addEventListener('keydown', (e) => {
  if (!review || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open], :popover-open')) return;
  if (e.target.closest('input, textarea, select')) return;
  const current = review.comments.find((c) => c.id === review.currentId);
  const card = current && review.cards.get(current.id);
  const actions = {
    n: () => step(1),
    p: () => step(-1),
    a: () => current?.status === 'pending' && !current.stale && !card.editing && decide(current.id, 'approved'),
    x: () => current?.status === 'pending' && !card.editing && decide(current.id, 'rejected'),
    e: () => card?.edit?.(),
  };
  if (!actions[e.key]) return;
  e.preventDefault();
  if (!e.repeat) actions[e.key]();
});

// You may have just installed Claude Code or signed in from a terminal.
addEventListener('focus', () => { if (review?.claude?.problem) connectClaude(); });

// Agents post drafts while the page is open, so keep looking for new ones.
setInterval(async () => {
  if (!review?.status || document.hidden) return;
  try {
    await pull();
  } catch (err) {
    if (err.status === 404) { toast(err.message, true); navigate('/', true); }
  }
}, 3000);

route();
