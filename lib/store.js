import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rangeText, relocate } from './diff.js';

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // AUTOINCREMENT: ids are never reused, so an agent holding an old session id can't write to a newer PR.
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner TEXT NOT NULL COLLATE NOCASE,
      repo TEXT NOT NULL COLLATE NOCASE,
      number INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      pr TEXT NOT NULL,
      files TEXT NOT NULL,
      UNIQUE (owner, repo, number)
    );
    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      side TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      line INTEGER NOT NULL,
      snippet TEXT NOT NULL,
      body TEXT NOT NULL,
      author TEXT,                -- agent name; NULL when written in the browser
      status TEXT NOT NULL        -- pending | approved | rejected
    );
    CREATE INDEX IF NOT EXISTS comments_session ON comments(session_id);
  `);

  function transaction(fn) {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const toSession = (row) =>
    row && {
      id: row.id,
      ref: { owner: row.owner, repo: row.repo, number: row.number },
      headSha: row.head_sha,
      pr: JSON.parse(row.pr),
      files: JSON.parse(row.files),
    };

  const store = {
    getSession: (id) => toSession(db.prepare('SELECT * FROM sessions WHERE id = ?').get(id)),

    listSessions: () =>
      db
        .prepare(
          `SELECT s.id, s.owner, s.repo, s.number, s.pr,
                  COALESCE(SUM(c.status = 'pending'), 0) AS pending,
                  COALESCE(SUM(c.status = 'approved'), 0) AS approved
           FROM sessions s LEFT JOIN comments c ON c.session_id = s.id
           GROUP BY s.id ORDER BY s.id DESC`,
        )
        .all()
        .map(({ pr, ...row }) => ({ ...row, title: JSON.parse(pr).title })),

    /** Creates the session, or refreshes its diff and moves existing comments to follow their code. */
    saveSession: ({ owner, repo, number }, { headSha, pr, files }) =>
      transaction(() => {
        const { id } = db
          .prepare(
            `INSERT INTO sessions (owner, repo, number, head_sha, pr, files) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (owner, repo, number) DO UPDATE
             SET head_sha = excluded.head_sha, pr = excluded.pr, files = excluded.files
             RETURNING id`,
          )
          .get(owner, repo, number, headSha, JSON.stringify(pr), JSON.stringify(files));

        for (const c of store.listComments({ id, files })) {
          if (!c.stale) continue;
          const file = files.find((f) => f.path === c.path);
          const moved = file && relocate(file, c.side, c.snippet);
          if (moved) {
            db.prepare('UPDATE comments SET start_line = ?, line = ? WHERE id = ?').run(moved.start, moved.end, c.id);
          } else if (c.status === 'approved') {
            // The code it was approved against is gone, so it needs another look.
            db.prepare("UPDATE comments SET status = 'pending' WHERE id = ?").run(c.id);
          }
        }
        return id;
      }),

    deleteSession: (id) => db.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes > 0,

    /** `stale` marks comments whose line no longer holds the code they were written about. */
    listComments: ({ id, files }) => {
      const byPath = new Map(files.map((f) => [f.path, f]));
      return db
        .prepare('SELECT * FROM comments WHERE session_id = ? ORDER BY id')
        .all(id)
        .map((c) => {
          const file = byPath.get(c.path);
          return {
            id: c.id,
            path: c.path,
            side: c.side,
            start_line: c.start_line,
            line: c.line,
            snippet: c.snippet,
            body: c.body,
            author: c.author,
            status: c.status,
            stale: !file || rangeText(file, c.side, c.start_line, c.line) !== c.snippet,
          };
        });
    },

    addComments: (sessionId, comments) =>
      transaction(() => {
        const insert = db.prepare(
          `INSERT INTO comments (session_id, path, side, start_line, line, snippet, body, author, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        return comments.map((c) =>
          Number(
            insert.run(sessionId, c.path, c.side, c.start_line, c.line, c.snippet, c.body, c.author, c.status)
              .lastInsertRowid,
          ),
        );
      }),

    updateComment: (id, { body, status }) =>
      db
        .prepare('UPDATE comments SET body = COALESCE(?, body), status = COALESCE(?, status) WHERE id = ?')
        .run(body ?? null, status ?? null, id),

    deleteComment: (id) => db.prepare('DELETE FROM comments WHERE id = ?').run(id),
  };
  return store;
}
