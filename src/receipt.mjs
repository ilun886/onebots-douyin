import { DatabaseSync } from 'node:sqlite';
import { normalizeText } from './text.mjs';

const CLOCK_SKEW_MS = 10000;
const EMOJI_OR_SURROGATE_RE = /[\uD800-\uDFFF\u2600-\u27BF\uFE0F\u200D]/;

function hasEmojiOrSurrogate(text) {
    return EMOJI_OR_SURROGATE_RE.test(text);
}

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
    if (code === '7523' || code === '8610' || ext['s:visible'] || ext['s:invisible']) {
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
        const receiptMessages = db.prepare(
            'SELECT payload FROM messages WHERE conversation_id = ? AND create_time >= ? ORDER BY create_time ASC',
        );
        const recent = db.prepare(
            'SELECT payload FROM messages WHERE conversation_id = ? ' +
            'ORDER BY create_time DESC LIMIT ?',
        );
        const latestTime = db.prepare(
            'SELECT MAX(create_time) AS max_time FROM messages',
        );
        function findMatching(matches, submittedAt, baseline, thread) {
            const seenIds = baseline?.seenIds;
            const since = baseline ? Math.max(0, submittedAt - CLOCK_SKEW_MS) : submittedAt;
            try {
                for (const { payload } of receiptMessages.iterate(thread, since)) {
                    const message = tryParseJson(payload);
                    if (!message || String(message.senderUid) !== route.senderUid
                        || !Object.hasOwn(message, 'version')) continue;
                    const msgId = message.msgId != null ? String(message.msgId) : '';
                    if (msgId && seenIds?.has(msgId)) continue;
                    if (!matches(message)) continue;
                    const result = classifyReceipt(message);
                    if (result.state !== 'unknown') return result;
                }
                return { state: 'unknown' };
            } catch (error) {
                if (isSqliteBusy(error)) return { state: 'unknown' };
                throw error;
            }
        }
        return {
            snapshot(thread = route.thread, submittedAt) {
                const seenIds = new Set();
                try {
                    const rows = submittedAt === undefined
                        ? recent.iterate(thread, 100)
                        : receiptMessages.iterate(thread, Math.max(0, submittedAt - CLOCK_SKEW_MS));
                    for (const { payload } of rows) {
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
            recentAnchors(limit = 10, thread = route.thread) {
                const plain = [];
                const withEmoji = [];
                const seen = new Set();
                try {
                    for (const { payload } of recent.iterate(thread, 60)) {
                        const message = tryParseJson(payload);
                        const text = extractMessageText(message);
                        if (!text || text.length < 2 || /[\r\n]/.test(text) || seen.has(text)) continue;
                        seen.add(text);
                        if (hasEmojiOrSurrogate(text)) {
                            withEmoji.push(text);
                        } else {
                            plain.push(text);
                            if (plain.length >= limit) break;
                        }
                    }
                } catch (error) {
                    if (!isSqliteBusy(error)) throw error;
                }
                return [...plain, ...withEmoji].slice(0, limit);
            },
            find(text, submittedAt, baseline, thread = route.thread) {
                const expected = normalizeText(text);
                return findMatching(message => extractMessageText(message) === expected,
                    submittedAt, baseline, thread);
            },
            findImage(digest, submittedAt, baseline, thread = route.thread) {
                return findMatching(message => {
                    if (message.msgType !== 27) return false;
                    const content = tryParseJson(message.content);
                    return content?.md5?.toLowerCase?.() === digest
                        || content?.resource_url?.md5?.toLowerCase?.() === digest;
                }, submittedAt, baseline, thread);
            },
            latestCreateTime() {
                try {
                    const row = latestTime.get();
                    const value = Number(row?.max_time ?? 0);
                    return Number.isFinite(value) ? value : 0;
                } catch (error) {
                    if (isSqliteBusy(error)) return 0;
                    throw error;
                }
            },
            listSelfTextSince(thread, sinceMs) {
                const found = [];
                try {
                    for (const { payload } of messages.iterate(thread, sinceMs)) {
                        const message = tryParseJson(payload);
                        if (!message || String(message.senderUid) !== route.senderUid || message.msgType !== 7
                            || !Object.hasOwn(message, 'version')) continue;
                        const text = extractMessageText(message);
                        const msgId = message.msgId != null ? String(message.msgId) : '';
                        if (!text || !/^\d+$/.test(msgId)) continue;
                        const receipt = classifyReceipt(message);
                        if (receipt.state === 'restricted') continue;
                        if (message.status !== 0) continue;
                        const createTime = Number(message.createTime ?? message.create_time ?? Date.now());
                        found.push({
                            id: msgId,
                            text,
                            createTime: Number.isFinite(createTime) && createTime > 0 ? createTime : Date.now(),
                        });
                    }
                } catch (error) {
                    if (!isSqliteBusy(error)) throw error;
                }
                return found;
            },
            close: () => db.close(),
        };
    } catch (error) {
        db.close();
        throw error;
    }
}
