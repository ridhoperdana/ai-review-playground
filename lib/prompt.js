/** Instructions an agent needs to review one session. "Copy agent prompt" in the UI copies this. */
export function agentPrompt(origin, { id, pr }) {
  const api = `${origin}/api/sessions/${id}`;
  return `Review this GitHub pull request: ${pr.url}

Leave your findings as draft comments in my local review tool. I check every draft before anything reaches GitHub, so do not post to GitHub yourself (no \`gh pr review\`, \`gh pr comment\` or GitHub API writes).

1. Read the diff. Every row shows the side and line number to use:
   curl -s ${api}/diff

2. Check which drafts already exist, so you don't repeat them:
   curl -s ${api}/comments

3. Post your findings in one request:
   curl -s -X POST ${api}/comments -H 'Content-Type: application/json' -d @- <<'JSON'
   {
     "author": "your agent name",
     "comments": [
       { "path": "src/example.js", "line": 42, "body": "Single-line comment" },
       { "path": "src/example.js", "start_line": 50, "line": 54, "body": "Comment on a range" },
       { "path": "src/example.js", "line": 17, "side": "LEFT", "body": "Comment on a removed line" }
     ]
   }
   JSON

Rules:
- "side" is "RIGHT" (added or unchanged lines, the default) or "LEFT" (removed lines).
- Only lines shown in the diff can be commented on. A range must stay inside one @@ hunk.
- If any comment is invalid, nothing is saved. The error says which one and which lines are allowed. Fix it and send the whole batch again.
- "body" is GitHub Markdown. It is posted under my name, so write it as a direct, specific review comment.
`;
}
