import { DatabaseSync } from 'node:sqlite';
import { normalizeText } from './text.mjs';

const CLOCK_SKEW_MS = 10000;

function tryParseJson(raw) {
    if (typeof raw !== 'string') return raw && typeof raw === 'object' ? raw : null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

function isSqliteBusy(error) {
    return error?.errcode === 5 || error?.errcode === 6
        || /database is (locked|busy)/i.test(String(error?.message ?? ''));
}

function extractMessageText(message) {
    if (message?.msgType !== 7) return null;
    const content = tryParseJson(message.content);
    if (typeof content?.text !== 'string') return null;
    const text = normalizeText(content.text);
    return text || null;
}

export function classifyReceipt(message) {
    const ext = message.ext ?? {};
    const code = String(ext.im_callback_status_code ?? '');
    if (code === '7523' || ext['s:visible'] || ext['s:invisible']) {
        return { state: 'restricted' };
    }
    if (code === '0' && message.status === 0 && /^\d+$/.test(String(message.msgId ?? ''))) {
        return { state: 'accepted', id: String(message.msgId) };
    }
    return { state: 'unknown' };
}

export function openReceipts(route) {
    const db = new DatabaseSync(route.receiptDb, { readOnly: true, timeout: 2000 });
    try {
        const messages = db.prepare(
            'SELECT payload FROM messages WHERE conversation_id = ? AND create_time >= ? ' +
            'ORDER BY create_time ASC LIMIT 100',
        );
        const recent = db.prepare(
            'SELECT payload FROM messages WHERE conversation_id = ? ' +
            'ORDER BY create_time DESC LIMIT ?',
        );
        return {
            snapshot() {
                const seenIds = new Set();
                try {
                    for (const { payload } of recent.iterate(route.thread, 100)) {
                        const message = tryParseJson(payload);
                        if (message?.msgId != null && String(message.msgId)) {
                            seenIds.add(String(message.msgId));
                        }
                    }
                } catch (error) {
                    if (isSqliteBusy(error)) return null;
                    throw error;
                }
                return { seenIds };
            },
            recentAnchors(limit = 10) {
                const anchors = [];
                const seen = new Set();
                try {
                    for (const { payload } of recent.iterate(route.thread, 50)) {
                        const message = tryParseJson(payload);
                        const text = extractMessageText(message);
                        if (!text || text.length < 2 || /[\r\n]/.test(text) || seen.has(text)) continue;
                        seen.add(text);
                        anchors.push(text);
                        if (anchors.length >= limit) break;
                    }
                } catch (error) {
                    if (!isSqliteBusy(error)) throw error;
                }
                return anchors;
            },
            find(text, submittedAt, baseline) {
                const expected = normalizeText(text);
                const seenIds = baseline?.seenIds;
                const since = baseline ? Math.max(0, submittedAt - CLOCK_SKEW_MS) : submittedAt;
                try {
                    for (const { payload } of messages.iterate(route.thread, since)) {
                        const message = tryParseJson(payload);
                        if (!message || String(message.senderUid) !== route.senderUid || message.msgType !== 7
                            || !Object.hasOwn(message, 'version')) continue;
                        const msgId = message.msgId != null ? String(message.msgId) : '';
                        if (msgId && seenIds?.has(msgId)) continue;
                        if (extractMessageText(message) !== expected) continue;
                        const result = classifyReceipt(message);
                        if (result.state !== 'unknown') return result;
                    }
                    return { state: 'unknown' };
                } catch (error) {
                    if (isSqliteBusy(error)) return { state: 'unknown' };
                    throw error;
                }
            },
            close: () => db.close(),
        };
    } catch (error) {
        db.close();
        throw error;
    }
}
