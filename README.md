# AI review playground

A local page where AI agents draft comments on a GitHub PR and you decide which ones get posted.

![Review page with one approved comment and one draft still to review](docs/screenshot.png)

## Start

```sh
npm start        # http://localhost:4777
```

Needs Node 22.13 or newer. There is nothing to install. It uses your `gh` login (`gh auth login`), or `GITHUB_TOKEN` if that is set.

## Use

1. Paste a PR link and open it.
2. Click **Copy agent prompt** and paste it into any agent that can run `curl` on this machine. Its drafts show up in the page within a few seconds.
3. Go through the drafts: `n` / `p` next and previous, `a` approve, `x` reject, `e` edit. Click a line number to write your own comment, and shift-click another to cover a range.
4. **Submit to GitHub** posts the approved comments as one review, then deletes the session.

Drafts you reject or never decide on are not posted.

## Agent API

An agent can also open a PR itself:

```sh
curl -s -X POST localhost:4777/api/sessions -H 'Content-Type: application/json' \
  -d '{"url":"https://github.com/owner/repo/pull/123"}'      # {"id": 1}
curl -s localhost:4777/api/sessions/1/prompt                 # full instructions for that session
```

| Request | What it does |
| --- | --- |
| `POST /api/sessions` | Open a PR, or refresh its diff if already open |
| `GET /api/sessions/:id/diff` | Diff as text, with side and line number on every row |
| `GET /api/sessions/:id/comments` | Existing comments and their status |
| `POST /api/sessions/:id/comments` | Add drafts, always as "to review" |

Approving, editing, deleting and submitting need the page's `Origin` header, so agents following the API can't do them. This prevents accidents. It is not a security boundary: a program on your machine could fake the header, or use your `gh` login directly.

## Good to know

- GitHub only accepts line comments on lines shown in the diff. Drafts anywhere else are refused with the list of allowed lines.
- If the PR gets new commits, submitting is blocked until you click **Refresh diff**. Comments move with their code. If the code is gone, the comment is set aside and can't be posted.
- Sessions live in `data/reviews.db` (SQLite). Set `PORT` or `DB_PATH` to change the defaults.

## Test

```sh
npm test         # uses a fake GitHub, posts nothing
```

Syntax highlighting is [highlight.js](https://highlightjs.org) 11.11.1 (BSD-3-Clause), in `public/vendor`.
