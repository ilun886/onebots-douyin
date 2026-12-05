import { setTimeout as sleep } from 'node:timers/promises';
import { isolatedAlias, readRoute, requireRoute } from './config.mjs';
import { classifyText } from './text.mjs';
import { openReceipts } from './receipt.mjs';
import { launchProfile, submitText } from './browser.mjs';

export { isolatedAccountDir } from './adapter-patch.mjs';
let sending = false;

export async function allowIncoming(account, thread, isGroup) {
    try {
        const settings = await readRoute();
        return permitsMessage(settings, account, isGroup ? thread : null);
    } catch (error) {
        console.warn('[douyin-web] Incoming route check failed:', error?.message || error);
        return false;
    }
}

export function permitsMessage(settings, account, thread) {
    const inBoundGroup = thread !== null && settings?.enabled === true && settings.thread === thread;
    if (account === isolatedAlias()) return inBoundGroup && settings.account === account;
    return !inBoundGroup;
}

export async function trySendGroupText(account, thread, message) {
    const settings = await readRoute();
    if (!permitsMessage(settings, account, thread)) throw new Error('douyin_conversation_not_allowed');
    if (account !== isolatedAlias()) return null;
    const route = requireRoute(settings);
    const text = classifyText(message);
    if (sending) throw new Error('cloud_sender_busy');

    sending = true;
    let browser;
    let receipts;
    try {
        receipts = openReceipts(route);
        const anchors = receipts.recentAnchors();
        browser = await launchProfile();
        const page = browser.pages()[0] ?? await browser.newPage();
        let baseline;
        const submittedAt = await submitText(page, route, text, {
            anchors,
            beforeClick: () => {
                baseline = receipts.snapshot();
            },
        });
        const deadline = Date.now() + 10000;
        do {
            const result = receipts.find(text, submittedAt, baseline);
            if (result.state === 'restricted') throw new Error('group_visibility_restricted');
            if (result.state === 'accepted') return result.id;
            await sleep(500);
        } while (Date.now() < deadline);
        throw new Error('group_delivery_unknown');
    } finally {
        try {
            receipts?.close();
        } finally {
            try {
                await browser?.close().catch(error => {
                    console.warn('[douyin-web] Browser close failed:', error.name);
                });
            } finally {
                sending = false;
            }
        }
    }
}
