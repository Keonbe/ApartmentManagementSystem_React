require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const mysql = require('mysql2/promise');

// Real-time relay for chat. The REST endpoints (send_message.php and friends)
// stay the source of truth for history; this server only has to be as strict as
// they are:
//   - a connection needs a live session token (the same `sessions` row the PHP
//     side checks), and the user is whoever that token belongs to;
//   - a client never says who it is: `sender_id` in a payload is ignored;
//   - a message passes the same checks as send_message.php and leaves the same
//     activity-log row.

const MAX_MESSAGE_LENGTH = 2000; // keep equal to send_message.php
const RATE_LIMIT_MESSAGES = 20;  // per socket (and per sender, from the messages table) ... keep equal to send_message.php
const RATE_LIMIT_WINDOW_MS = 10_000; // ... per window

// Same list as backend/cors.php. Override with ALLOWED_ORIGINS (comma separated).
const DEFAULT_ORIGINS = [
    'https://angcanan-ams.com',
    'https://www.angcanan-ams.com',
    'http://localhost:5174',
    'http://localhost:5173',
    'http://168.107.72.9',
];
const configuredOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
const ALLOWED_ORIGINS = configuredOrigins.length ? configuredOrigins : DEFAULT_ORIGINS;

// Matches APP_TIMEZONE (Asia/Manila = +08:00) so messages.created_at agrees with PHP.
const DB_TIME_ZONE = process.env.DB_TIME_ZONE || '+08:00';

const app = express();
app.use(cors({ origin: ALLOWED_ORIGINS }));
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: ALLOWED_ORIGINS,
        methods: ['GET', 'POST'],
    },
});

const dbConfig = {
    host: process.env.DB_HOST || 'localhost',
    port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD ?? '',
    database: process.env.DB_NAME || 'ams_db',
};

let pool;

function createPool() {
    pool = mysql.createPool(dbConfig);
    // Every pooled connection uses the same clock as the PHP side.
    // Strict mode too, as in backend/config.php: bad values are refused, never cut.
    pool.pool.on('connection', (conn) => {
        conn.query('SET time_zone = ?', [DB_TIME_ZONE]);
        conn.query("SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@sql_mode, ''), 'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION')");
    });
    console.log('Database pool created.');
}

createPool();

// One unread "New Message" notice per conversation; the same rule and wording as
// notify_new_chat_message() in backend/config.php.
async function notifyNewMessage(senderId, receiverId, receiverRole) {
    const meta = `chat:${senderId}`;
    const [unread] = await pool.execute(
        "SELECT id FROM notifications WHERE user_id = ? AND type = 'chat_message' AND metadata_value = ? AND is_read = 0 AND is_archived = 0 LIMIT 1",
        [receiverId, meta],
    );
    if (unread.length) {
        await pool.execute('UPDATE notifications SET created_at = NOW() WHERE id = ?', [unread[0].id]);
        return;
    }
    let message = 'The management office sent you a message.';
    if (receiverRole === 'admin') {
        const [who] = await pool.execute('SELECT first_name, last_name, suffix FROM users WHERE id = ?', [senderId]);
        const name = [who[0]?.first_name, who[0]?.last_name, who[0]?.suffix].map((p) => String(p ?? '').trim()).filter(Boolean).join(' ');
        message = `${name || 'A tenant'} sent you a message.`;
    }
    await pool.execute(
        "INSERT INTO notifications (user_id, type, title, message, status, metadata_value, is_read) VALUES (?, 'chat_message', 'New Message', ?, 'Resolved', ?, 0)",
        [receiverId, message, meta],
    );
}

// The session behind a token, or null: the same rule as get_authenticated_user()
// in backend/config.php (live role and archive state from `users`, unexpired).
// The table holds the token's SHA-256 (session_token_hash()).
async function sessionUser(token) {
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/i.test(token)) return null;
    const [rows] = await pool.execute(
        `SELECT s.user_id, u.role
           FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token = ? AND s.expires_at > NOW() AND u.is_archived = 0`,
        [crypto.createHash('sha256').update(token).digest('hex')],
    );
    return rows.length ? { id: Number(rows[0].user_id), role: rows[0].role } : null;
}

// Handshake: no valid session, no connection.
io.use(async (socket, next) => {
    try {
        const user = await sessionUser(socket.handshake.auth?.token);
        if (!user) return next(new Error('unauthorized'));
        socket.data.userId = user.id;
        socket.data.token = socket.handshake.auth.token;
        socket.data.sent = [];
        next();
    } catch (error) {
        console.error('Socket auth error:', error.code || error.message);
        next(new Error('unavailable'));
    }
});

const toId = (value) => (Number.isInteger(value) && value > 0 ? value : (/^\d+$/.test(String(value)) ? Number(value) : 0));

function rateLimited(socket) {
    const now = Date.now();
    socket.data.sent = socket.data.sent.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (socket.data.sent.length >= RATE_LIMIT_MESSAGES) return true;
    socket.data.sent.push(now);
    return false;
}

io.on('connection', (socket) => {
    const userId = socket.data.userId;
    // The only room a client can be in is its own.
    socket.join(`user_${userId}`);

    // Older clients still emit `join`; the id they send is ignored.
    socket.on('join', () => socket.join(`user_${userId}`));

    socket.on('disconnect', () => {});

    socket.on('send_message', async (data, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        const fail = (message, code = 'invalid') => {
            socket.emit('error', { message, code });
            reply({ ok: false, error: message, code });
        };

        try {
            if (rateLimited(socket)) return fail('You are sending messages too quickly. Please wait a moment.', 'rate_limited');

            // Logged out or revoked since the handshake: drop the connection.
            const user = await sessionUser(socket.data.token);
            if (!user || user.id !== userId) {
                fail('Your session has ended. Please sign in again.', 'unauthorized');
                return socket.disconnect(true);
            }

            const receiverId = toId(data?.receiver_id);
            const replyToId = data?.reply_to_id == null ? null : toId(data.reply_to_id);
            const text = typeof data?.message === 'string' ? data.message.trim() : '';

            if (!receiverId || !text) return fail('Missing required fields');
            if (Array.from(text).length > MAX_MESSAGE_LENGTH) {
                return fail(`Messages can be up to ${MAX_MESSAGE_LENGTH} characters.`);
            }
            if (receiverId === userId) return fail('Cannot send a message to yourself');

            const [people] = await pool.execute('SELECT id, role, is_archived FROM users WHERE id IN (?, ?)', [userId, receiverId]);
            if (people.length < 2) return fail('User not found');

            // Chat is between a tenant and the office only, and an archived account
            // cannot be written to (same rule as send_message.php, security_audit CH-3).
            const roles = Object.fromEntries(people.map((p) => [Number(p.id), p.role]));
            const pair = [roles[userId], roles[receiverId]].sort().join('/');
            if (pair !== 'admin/user') return fail('You can only message the management office.', 'forbidden');
            const receiver = people.find((p) => Number(p.id) === receiverId);
            if (Number(receiver.is_archived) === 1) {
                return fail('This account is no longer active, so it cannot receive messages.', 'forbidden');
            }

            // The per-socket limit above does not stop one account opening many
            // sockets, so the same cap is counted from the messages table (the
            // count send_message.php uses).
            const [recent] = await pool.execute(
                `SELECT COUNT(*) AS n FROM messages WHERE sender_id = ? AND created_at > (NOW() - INTERVAL ${RATE_LIMIT_WINDOW_MS / 1000} SECOND)`,
                [userId],
            );
            if (Number(recent[0].n) >= RATE_LIMIT_MESSAGES) {
                return fail('You are sending messages too quickly. Please wait a moment.', 'rate_limited');
            }

            // A message between a tenant and the office follows the tenant's unresolved
            // complaint (same rule as send_message.php); the client never says so.
            let complaintId = null;
            if (roles[userId] !== roles[receiverId]) {
                const tenantId = roles[userId] === 'user' ? userId : (roles[receiverId] === 'user' ? receiverId : null);
                if (tenantId !== null) {
                    const [open] = await pool.execute(
                        "SELECT id FROM complaints WHERE user_id = ? AND status IN ('Open', 'In Review') ORDER BY id DESC LIMIT 1",
                        [tenantId],
                    );
                    if (open.length) complaintId = Number(open[0].id);
                }
            }

            if (replyToId) {
                const [target] = await pool.execute(
                    `SELECT id FROM messages
                      WHERE id = ? AND ((sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?))`,
                    [replyToId, userId, receiverId, receiverId, userId],
                );
                if (!target.length) return fail('Reply target not found in this conversation');
            }

            const [result] = await pool.execute(
                'INSERT INTO messages (sender_id, receiver_id, message, reply_to_id, complaint_id) VALUES (?, ?, ?, ?, ?)',
                [userId, receiverId, text, replyToId, complaintId],
            );
            // Same row send_message.php writes ('chat' is normalised to 'system' there).
            await pool.execute(
                'INSERT INTO activity_logs (performed_by, category, action, details) VALUES (?, ?, ?, ?)',
                [userId, 'system', 'send_message', `Messaged user ${receiverId}`],
            );

            // The message is saved: a failed notice is logged, never reported to the sender.
            try {
                await notifyNewMessage(userId, receiverId, roles[receiverId]);
            } catch (error) {
                console.error('Error saving the message notice:', error.code || error.message);
            }

            const newMessage = {
                id: result.insertId,
                sender_id: userId,
                receiver_id: receiverId,
                message: text,
                attachment_path: null,
                reply_to_id: replyToId,
                complaint_id: complaintId,
                created_at: new Date(),
            };

            io.to(`user_${receiverId}`).emit('receive_message', newMessage);
            // The sender's other tabs get it too.
            io.to(`user_${userId}`).emit('receive_message', newMessage);
            reply({ ok: true, message: newMessage });

            // Ids only: message bodies are private and stay out of the logs.
            console.log(`Message ${result.insertId} from ${userId} to ${receiverId}`);
        } catch (error) {
            console.error('Error saving message:', error.code || error.message);
            fail('Failed to send message', 'server_error');
        }
    });

    socket.on('typing', (data) => {
        const receiverId = toId(data?.receiver_id);
        if (!receiverId || receiverId === userId) return;
        io.to(`user_${receiverId}`).emit(data?.is_typing ? 'user_typing' : 'user_stop_typing', { sender_id: userId });
    });

    // "Something in our chat changed" (a resolution question asked or answered, a
    // report or inquiry status, a message sent over HTTP). Only a nudge: it carries
    // no content, and the client reloads through the API, which checks access.
    // Sent to the other person and to the sender's other tabs.
    socket.on('chat_updated', (data) => {
        const receiverId = toId(data?.receiver_id);
        if (!receiverId || receiverId === userId) return;
        const now = Date.now();
        if (now - (socket.data.lastNudge || 0) < 300) return;
        socket.data.lastNudge = now;
        io.to(`user_${receiverId}`).emit('chat_updated', { other_user_id: userId });
        socket.to(`user_${userId}`).emit('chat_updated', { other_user_id: receiverId });
    });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
    console.log(`WebSocket server running on port ${PORT}`);
});
