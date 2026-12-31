# AI review playground

**Let AI draft the code review. You decide what gets posted.**

AI is quick at finding problems in a pull request. But its comments go out under your name, and some of them will be wrong, off-topic or badly put. AI review playground gives you a place to check them first: the drafts appear next to the code on a page on your own machine, you approve, edit or reject each one, and only the ones you approve reach GitHub.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img src="docs/screenshot.png" alt="Review page with two comments Claude drafted next to the code: one approved, one waiting for a decision">
</picture>

**[Get started](#get-started)** · [How it works](#how-it-works) · [Your own rules](#your-own-review-rules) · [Security](#how-claude-is-connected) · [Agent API](#agent-api)

## Why use it

- **Your teammates only see comments you stand behind.** Drafts you reject or never decide on are not posted.
- **Review at keyboard speed.** Jump between drafts, approve, reject and edit with single keys, right next to the code.
- **Use the AI you already have.** Run Claude Code with one click, or bring any agent that can run `curl` on your machine.
- **It checks what your team cares about.** Put your standards in a `rules.md` and they go to the AI with every review.
- **It is careful with untrusted code.** When you review with Claude in the app, Claude can only read the PR's repository and add drafts. It has no shell, no web and no access to your files.
- **Easy on the eyes.** Syntax highlighting, and a light and dark look that follows your system.
- **Nothing to install but Node.** No npm packages, no build step, no extra account.

## Get started

You need Node 22.13 or newer, and a GitHub login: either the [GitHub CLI](https://cli.github.com) (`gh auth login`) or a `GITHUB_TOKEN`.

```sh
git clone https://github.com/ridhoperdana/ai-review-playground.git
cd ai-review-playground
npm start        # http://localhost:4777
```

Open the page, paste a PR link, and start your first review.

To review with Claude inside the app you also need [Claude Code](https://claude.com/claude-code), signed in (`claude auth login`). The app finds it on its own. Set `CLAUDE_CODE_EXECUTABLE` if it is somewhere unusual (on Windows, point it at `claude.exe`, not `claude.cmd`).

## How it works

1. **Open a PR.** Choose who reviews under **Review with**, then paste the PR link. Your browser remembers the choice, and it applies to every review you open.

   ![Start page with a field for the PR link, the reviewer menu and two open reviews](docs/open-pr.png)

2. **Let the AI draft.**
   - **Claude Code, directly in this app**: click **Review with Claude**. The menu next to it picks the model (the latest of its kind, or an exact version) and how much reasoning it uses, and your browser remembers the choice. Drafts show up in the page as Claude finds them, and you can stop it at any time.

     ![Menu for choosing the Claude model and how much reasoning it uses](docs/choose-model.png)

     ![Claude reviewing a PR, with its progress shown above the diff](docs/reviewing.png)

   - **External agent, using a copied prompt**: click **Copy prompt** and paste it into any agent that can run `curl` on this machine. Its drafts show up in the page within a few seconds.

3. **Make the calls.** Go through the drafts with the keys below. Click a line number to write your own comment, and shift-click another to cover a range.

   ![Writing your own comment on two lines of the diff](docs/own-comment.png)

4. **Submit to GitHub.** Choose to comment, approve or request changes. The approved comments are posted as one review, and the session is deleted.

   ![Submit dialog with a summary, a choice of verdict and a warning about undecided drafts](docs/submit.png)

| Key | Action |
| --- | --- |
| `n` / `p` | Next / previous draft |
| `a` | Approve |
| `x` | Reject |
| `e` | Edit |

## Your own review rules

Every team has its own idea of a good review. To tell the agent yours, create a `rules.md` in this folder. It is optional, and git ignores it.

```md
- Flag any new endpoint without a permission check.
- Don't comment on test files.
- Keep each comment under three sentences.
```

It is added to the prompt for Claude and for agents using the API, on every PR you review. Changes apply from the next review, with no restart. Where your rules disagree with the app's defaults, such as skipping nitpicks, yours win.

Only the file in this folder counts. A `rules.md` inside the PR's repository is never used as rules, because the text of a PR can't be trusted.

## How Claude is connected

The app starts your installed `claude` in the background and gives it the diff.

- Claude gets two tools, served by this app over MCP: add draft comments, and read files from the PR's repository on GitHub. It has no shell, web or access to your files, because the text of a PR can't be trusted.
- It uses your Claude Code login and `~/.claude/CLAUDE.md`, and your default model and reasoning unless you pick others. Reviews count towards your usual Claude usage. Your hooks, skills and other MCP servers are off.
- The app runs on your machine, but the diff and any files Claude reads go to the model provider your Claude Code uses, as in any Claude Code session.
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
| `POST /api/sessions/:id/claude` | Start a review by Claude Code. Send `{}`, or pick a `model` and `effort` |

An agent can also have Claude review a PR, for example one it wrote itself, and then judge the drafts:

```sh
curl -s -X POST localhost:4777/api/sessions/1/claude -H 'Content-Type: application/json' -d '{}'
curl -s localhost:4777/api/sessions/1/comments               # repeat until claude.state is no longer "running"
```

These reviews count towards your Claude usage too. After new commits, open the PR again and start another review: Claude then also checks whether the earlier comments were fixed.

Approving, editing, deleting, submitting and stopping Claude need the page's `Origin` header, so agents following the API can't do them. This prevents accidents. It is not a security boundary: a program on your machine could fake the header, or use your `gh` login directly.

## Good to know

- GitHub only accepts line comments on lines shown in the diff. Drafts anywhere else are refused with the list of allowed lines.
- If the PR gets new commits, submitting is blocked until you click **Refresh diff**. Comments move with their code. If the code is gone, the comment is set aside and can't be posted.
- Sessions live in `data/reviews.db` (SQLite). Set `PORT` or `DB_PATH` to change the defaults.

## Test

```sh
npm test         # uses a fake GitHub, posts nothing
```

Syntax highlighting is [highlight.js](https://highlightjs.org) 11.11.1 (BSD-3-Clause), in `public/vendor`.
