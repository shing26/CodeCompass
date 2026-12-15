import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { ChatStore } from './store';

/**
 * B9-E — `ChatStore.deleteSession` must remove the session AND its messages
 * atomically (no orphaned chat_messages), report existence, and never touch
 * another conversation.
 */
function makeStore(): { db: Database.Database; store: ChatStore } {
  const db = new Database(':memory:');
  const store = new ChatStore(db);
  store.init();
  return { db, store };
}

describe('B9-E ChatStore.deleteSession', () => {
  it('removes the session, its messages, and drops it from listSessions', () => {
    const { db, store } = makeStore();
    store.createSession('s1', 'repo-1', '要删的会话');
    store.addMessage('s1', 'user', '问题');
    store.addMessage('s1', 'assistant', '答案');

    expect(store.deleteSession('s1')).toBe(true);

    expect(store.getSession('s1')).toBeUndefined();
    expect(store.getMessages('s1')).toEqual([]);
    expect(store.listSessions().map((s) => s.id)).not.toContain('s1');
    // No orphaned message rows survive the session.
    const orphan = db
      .prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?')
      .get('s1') as { n: number };
    expect(orphan.n).toBe(0);
    db.close();
  });

  it('leaves other sessions and their messages untouched', () => {
    const { db, store } = makeStore();
    store.createSession('s1', 'repo-1', '删这个');
    store.addMessage('s1', 'user', 's1 问');
    store.createSession('s2', 'repo-1', '留这个');
    store.addMessage('s2', 'user', 's2 问');
    store.addMessage('s2', 'assistant', 's2 答');

    store.deleteSession('s1');

    expect(store.getSession('s2')?.title).toBe('留这个');
    expect(store.getMessages('s2').map((m) => m.content)).toEqual(['s2 问', 's2 答']);
    db.close();
  });

  it('returns false for an unknown id and deletes nothing', () => {
    const { db, store } = makeStore();
    store.createSession('s1', 'repo-1', '仍在');
    expect(store.deleteSession('missing')).toBe(false);
    expect(store.listSessions().map((s) => s.id)).toEqual(['s1']);
    db.close();
  });
});
