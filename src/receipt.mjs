import { DatabaseSync } from 'node:sqlite';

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
    const db = new DatabaseSync(route.receiptDb, { readOnly: true });
    try {
        const messages = db.prepare(
            'SELECT payload FROM messages WHERE conversation_id = ? AND create_time >= ? ' +
            'ORDER BY create_time ASC LIMIT 100',
        );
        return {
            find(text, submittedAt) {
                for (const { payload } of messages.iterate(route.thread, submittedAt)) {
                    const message = JSON.parse(payload);
                    if (String(message.senderUid) !== route.senderUid || message.msgType !== 7
                        || !Object.hasOwn(message, 'version')) continue;
                    const content = typeof message.content === 'string'
                        ? JSON.parse(message.content)
                        : message.content;
                    if (content?.text !== text) continue;
                    const result = classifyReceipt(message);
                    if (result.state !== 'unknown') return result;
                }
                return { state: 'unknown' };
            },
            close: () => db.close(),
        };
    } catch (error) {
        db.close();
        throw error;
    }
}
