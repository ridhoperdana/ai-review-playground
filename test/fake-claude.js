#!/usr/bin/env node
// Stands in for the Claude Code CLI. FAKE_CLAUDE picks what it does.
const mode = process.env.FAKE_CLAUDE;
const args = process.argv.slice(2);

if (args[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
  process.exit();
}
if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: mode !== 'signed-out' }));
  process.exit(mode === 'signed-out' ? 1 : 0);
}

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const { url } = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.review;
const finish = (result, is_error = false) => console.log(JSON.stringify({ type: 'result', result, is_error }));

async function rpc(method, params, id = 1) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return res.status === 202 ? null : res.json();
}
const tool = async (name, input) => (await rpc('tools/call', { name, arguments: input })).result;

if (mode === 'limit') {
  finish('You have hit your usage limit', true);
  process.exit(1);
}
if (mode === 'crash') {
  console.error('boom');
  process.exit(3);
}
if (mode === 'offline') {
  finish('I have no tools');
  process.exit();
}

await rpc('initialize', { protocolVersion: '2025-11-25' });
await rpc('notifications/initialized', undefined, undefined);
await rpc('tools/list');
if (mode === 'hang') {
  await tool('add_comments', { comments: [{ path: 'src/total.js', line: 2, body: 'early' }] });
  setInterval(() => {}, 1000);
} else {
  const bad = await tool('add_comments', { comments: [{ path: 'src/total.js', line: 10, body: 'x' }] });
  await tool('add_comments', { comments: [{ path: 'src/total.js', line: 2, body: 'from claude', status: 'approved' }] });
  const reads = [];
  for (const path of ['src/total.js', '', '../../other/contents/secret', 'nope.js']) reads.push((await tool('read_file', { path })).content[0].text);
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  const choice = [option('--model'), option('--effort'), process.env.CLAUDE_CODE_EFFORT_LEVEL ?? null];
  finish(JSON.stringify({ choice, prompt, sawDiff: prompt.includes('RIGHT     2 +   let sum = 0;'), bad, reads, tools: args[args.indexOf('--tools') + 1] }));
}
