# AI review playground

A local page where AI agents draft comments on a GitHub PR and you decide which ones get posted.

![Review page after Claude added its drafts, with one comment already approved](docs/screenshot.png)

## Start

```sh
npm start        # http://localhost:4777
```

Needs Node 22.13 or newer. There is nothing else to install. It uses your `gh` login (`gh auth login`), or `GITHUB_TOKEN` if that is set.

To review with Claude inside the app you need [Claude Code](https://claude.com/claude-code), signed in (`claude auth login`). The app finds it on its own. Set `CLAUDE_CODE_EXECUTABLE` if it is somewhere unusual (on Windows, point it at `claude.exe`, not `claude.cmd`).

## Use

1. Choose who reviews under **Review with**, then paste a PR link and open it. Your browser remembers the choice, and it applies to every review you open.
2. Start the review:
   - **Claude Code, directly in this app**: click **Review with Claude**. The menu next to it picks the model (the latest of its kind, or an exact version) and how much reasoning it uses, and your browser remembers the choice. Drafts show up in the page as Claude finds them, and you can stop it at any time.
   - **External agent, using a copied prompt**: click **Copy prompt** and paste it into any agent that can run `curl` on this machine. Its drafts show up in the page within a few seconds.
3. Go through the drafts: `n` / `p` next and previous, `a` approve, `x` reject, `e` edit. Click a line number to write your own comment, and shift-click another to cover a range.
4. **Submit to GitHub** posts the approved comments as one review, then deletes the session.

Drafts you reject or never decide on are not posted.

## Your own review rules

To tell the agent what to look for, create a `rules.md` in this folder. It is optional, and git ignores it.

```md
- Flag any new endpoint without a permission check.
- Don't comment on test files.
- Keep each comment under three sentences.
```

It is added to the prompt for Claude and for agents using the API, on every PR you review. Changes apply from the next review, with no restart. Where your rules disagree with the app's defaults, such as skipping nitpicks, yours win.

Only the file in this folder counts. A `rules.md` inside the PR's repository is never used as rules, because the text of a PR can't be trusted.

## How Claude is connected

The app starts your installed `claude` in the background and gives it the diff. It is a much smaller take on [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp), with no SDK or other dependencies.

- Claude gets two tools, served by this app over MCP: add draft comments, and read files from the PR's repository on GitHub. It has no shell, web or access to your files, because the text of a PR can't be trusted.
- It uses your Claude Code login and `~/.claude/CLAUDE.md`, and your default model and reasoning unless you pick others. Reviews count towards your usual Claude usage. Your hooks, skills and other MCP servers are off.
- If the PR gets new commits and you refresh the diff, a running review is stopped, since its line numbers may be wrong.

## Agent API

Only Claude Code is built in. Any other agent that can run `curl` on this machine can add drafts through the API. **Copy prompt** gives it the instructions for one PR, or it can open a PR itself:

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
