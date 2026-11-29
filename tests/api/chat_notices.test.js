// Chat gaps (checklist 7.1, 7.6): the admin can write to a tenant who never wrote,
// and a new message leaves one unread in-app notice per conversation, cleared when
// the conversation is read (send_message.php, get_chat_history.php).
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { api, loginAs } from './lib/api.js';
import { q, one } from './lib/db.js';

let admin, maria, adminId;
const MARIA = 2;

const send = (token, receiver_id, message = 'Hello') => api('send_message.php', { token, json: { receiver_id, message } });
const read = (token, other) => api('get_chat_history.php', { token, query: { other_user_id: other, mark_as_read: 1 } });
const notices = (userId) => q("SELECT title, message, is_read, status, metadata_value, created_at FROM notifications WHERE user_id = ? AND type = 'chat_message' ORDER BY id", [userId]);

beforeAll(async () => {
  [admin, maria] = await Promise.all([loginAs('admin'), loginAs('maria')]);
  adminId = (await one("SELECT id FROM users WHERE email_address = 'admin@gmail.com'")).id;
});
beforeEach(async () => {
  await q("DELETE FROM notifications WHERE type = 'chat_message'");
  await q('DELETE FROM messages');
});

describe('the admin writes first', () => {
  it('sends to a tenant with no conversation, who sees it and gets a notice', async () => {
    const res = await send(admin, MARIA, 'Your keys are ready');
    expect(res.body.success, res.text).toBe(true);
    const list = (await api('get_conversations.php', { token: maria })).body.conversations;
    expect(list.map((c) => Number(c.other_user_id))).toContain(adminId);
    expect(await notices(MARIA)).toEqual([expect.objectContaining({
      title: 'New Message', message: 'The management office sent you a message.', is_read: 0, status: 'Resolved', metadata_value: `chat:${adminId}`,
    })]);
    const feed = (await api('get_notifications.php', { token: maria })).body;
    expect(feed.notifications.some((n) => n.type === 'chat_message')).toBe(true);
  });

  it('never puts the message text in the notice', async () => {
    await send(admin, MARIA, 'PRIVATE-WORDS');
    expect((await notices(MARIA))[0].message).not.toContain('PRIVATE-WORDS');
  });
});

describe('one notice per conversation', () => {
  it('stays one while unread, and moves to the top', async () => {
    await send(admin, MARIA);
    await q("UPDATE notifications SET created_at = NOW() - INTERVAL 1 HOUR WHERE type = 'chat_message'");
    const before = (await notices(MARIA))[0].created_at;
    await send(admin, MARIA);
    const after = await notices(MARIA);
    expect(after).toHaveLength(1);
    expect(after[0].created_at > before).toBe(true);
  });

  it('is cleared when the conversation is read, and the next message raises a new one', async () => {
    await send(admin, MARIA);
    expect((await read(maria, adminId)).status).toBe(200);
    expect((await notices(MARIA)).map((n) => n.is_read)).toEqual([1]);
    await send(admin, MARIA);
    expect((await notices(MARIA)).map((n) => n.is_read)).toEqual([1, 0]);
  });

  it('reading without marking leaves it unread', async () => {
    await send(admin, MARIA);
    await api('get_chat_history.php', { token: maria, query: { other_user_id: adminId } });
    expect((await notices(MARIA))[0].is_read).toBe(0);
  });
});

describe('a tenant writes', () => {
  it('names the tenant to the admin, and the admin reading it clears it', async () => {
    await send(maria, adminId, 'The tap leaks');
    const rows = await notices(adminId);
    expect(rows).toHaveLength(1);
    expect(rows[0].message).toMatch(/Maria .*Santos sent you a message\./);
    const feed = (await api('get_notifications.php', { token: admin })).body.notifications;
    expect(feed.some((n) => n.type === 'chat_message')).toBe(true);
    await read(admin, MARIA);
    expect((await notices(adminId))[0].is_read).toBe(1);
    expect(await notices(MARIA)).toHaveLength(0);
  });

  it('a refused message leaves no notice', async () => {
    expect((await send(maria, 3)).status).toBe(403);
    expect((await send(maria, adminId, 'x'.repeat(2001))).status).toBe(400);
    expect((await q("SELECT COUNT(*) AS c FROM notifications WHERE type = 'chat_message'"))[0].c).toBe(0);
  });
});
