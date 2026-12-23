// The small part of MCP (Streamable HTTP, JSON responses only) that Claude Code needs to call our tools.
import { HttpError } from './github.js';

const PROTOCOL_VERSION = '2025-06-18';
const MAX_FILE_CHARS = 50_000; // Claude Code cuts off tool results at about 25k tokens
const MAX_LINE_CHARS = 2_000;

const TOOLS = [
  {
    name: 'add_comments',
    description: 'Save draft review comments for the person to check. If any comment is invalid, none are saved and the error says why.',
    inputSchema: {
      type: 'object',
      required: ['comments'],
      properties: {
        comments: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['path', 'line', 'body'],
            properties: {
              path: { type: 'string', description: 'File path exactly as shown in the diff' },
              line: { type: 'integer', description: 'Line to comment on, or the last line of a range' },
              start_line: { type: 'integer', description: 'First line of a range. Leave out for a single line.' },
              side: { type: 'string', enum: ['RIGHT', 'LEFT'], description: 'RIGHT (default) for added or unchanged lines, LEFT for removed lines' },
              body: { type: 'string', description: 'The comment, in GitHub Markdown' },
            },
          },
        },
      },
    },
  },
  {
    name: 'read_file',
    description: "Read a file from the PR's repository, as it is with the PR applied. Give a folder path to list it, or an empty path for the root.",
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string' },
        start_line: { type: 'integer', description: 'First line to return. Default 1.' },
      },
    },
  },
];

/** Very long lines are minified code or data, so the rest is left out, but never silently. */
const cutLine = (line) =>
  line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)} (line cut, ${line.length - MAX_LINE_CHARS} more characters not shown)` : line;

/** Numbers the lines, and stops early on long files with a note on how to get the rest. */
export function numberLines(text, start = 1) {
  const lines = text.split('\n');
  const first = Math.max(1, Number.isInteger(start) ? start : 1);
  if (first > lines.length) return `The file has only ${lines.length} lines.`;
  let out = '';
  for (let n = first; n <= lines.length; n++) {
    if (out.length > MAX_FILE_CHARS) return `${out}(file continues, call read_file again with start_line ${n})`;
    out += `${n}\t${cutLine(lines[n - 1])}\n`;
  }
  return out;
}

/** Answers one JSON-RPC message. Returns null for notifications, which get no answer. `tools` maps name -> async (args) => text. */
export async function answerMcp({ id, method, params }, tools) {
  if (id === undefined) return null;
  const result = (value) => ({ jsonrpc: '2.0', id, result: value });
  const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  if (method === 'initialize') {
    return result({ protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'ai-review-playground', version: '1.0.0' } });
  }
  if (method === 'ping') return result({});
  if (method === 'tools/list') return result({ tools: TOOLS });
  if (method !== 'tools/call') return error(-32601, `Unknown method ${method}`);
  if (!Object.hasOwn(tools, params?.name)) return error(-32602, `Unknown tool ${params?.name}`);

  try {
    return result({ content: [{ type: 'text', text: await tools[params.name](params.arguments ?? {}) }] });
  } catch (err) {
    // Tool failures go back as text, so Claude can read them and correct itself.
    if (!(err instanceof HttpError)) console.error(err);
    const text = err instanceof HttpError ? err.message : 'Something broke in the review app.';
    return result({ content: [{ type: 'text', text }], isError: true });
  }
}
