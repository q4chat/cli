import { closeSync, lstatSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { privateDir, root } from './system.mjs';
import { parseMessages } from './protocol.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export async function chatHistory(action, input, path = join(root, 'web-history.sqlite')) {
  await privateDir(dirname(path));
  try { closeSync(openSync(path, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077)) throw new Error('Local history requires a private file owned by you.');
  const db = new DatabaseSync(path, { timeout: 1500 });
  try {
    db.exec(`PRAGMA secure_delete = ON; CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, title TEXT NOT NULL,
      updated INTEGER NOT NULL, messages TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS chats_by_updated ON chats(updated DESC);`);
    if (action === 'list') return db.prepare('SELECT id, title, updated FROM chats ORDER BY updated DESC LIMIT 200').all();
    const { id, revision } = input ?? {};
    if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Invalid chat ID.');
    if (action === 'load') {
      const row = db.prepare('SELECT revision, messages FROM chats WHERE id = ?').get(id);
      if (!row) throw new Error('This chat has been deleted.');
      return { revision: row.revision, messages: JSON.parse(row.messages) };
    }
    if (action === 'delete') {
      db.prepare('DELETE FROM chats WHERE id = ?').run(id);
      return { deleted: true };
    }
    const messages = parseMessages(input.messages, true, true);
    const first = messages[0].content;
    const title = (typeof first === 'string' ? first : first[0].text).replace(/\s+/g, ' ').trim().slice(0, 90) || 'Image chat';
    const saved = JSON.stringify(messages);
    const updated = Date.now();
    const version = Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
    const changes = version ? db.prepare(`UPDATE chats SET revision = revision + 1, title = ?, updated = ?, messages = ?
      WHERE id = ? AND revision = ?`).run(title, updated, saved, id, version).changes
      : db.prepare('INSERT OR IGNORE INTO chats VALUES (?, 1, ?, ?, ?)').run(id, title, updated, saved).changes;
    if (!changes) throw new Error('History changed in another window. Reopen this conversation before saving again.');
    return { revision: version + 1 };
  } finally {
    db.close();
  }
}
