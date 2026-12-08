import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { browserState, isolatedAlias, listAllowedTargets, normalizeTriggerKeywords, readRoute, requireRoute } from './config.mjs';
import { classifyText, normalizeText } from './text.mjs';
import { openReceipts } from './receipt.mjs';
import { launchProfile, submitImage, submitText, verifyGroup } from './browser.mjs';
import { decodeIncomingImage, decodeOutgoingImage } from './image.mjs';

export { isolatedAccountDir } from './adapter-patch.mjs';

const browserIdentityMs = 10 * 60 * 1000;
const browserMaxAgeMs = 2 * 60 * 60 * 1000;
const browserLaunchTimeoutMs = 30 * 1000;
const browserVerifyTimeoutMs = 35 * 1000;
const browserReadyTimeoutMs = browserLaunchTimeoutMs + browserVerifyTimeoutMs;
const browserSubmitTimeoutMs = 45 * 1000;
const browserCloseTimeoutMs = 5 * 1000;
const maxSendQueueDepth = 20;
const maxTrackedIds = 1000;
const inFlightTtlMs = 45 * 1000;

export async function withTimeout(promise, ms, label) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(label)), ms);
                timer.unref?.();
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function forceKillProfileChromium() {
    if (process.platform !== 'linux') return;
    const profileDir = join(browserState, 'profile');
    const marker = `--user-data-dir=${profileDir}`;
    try {
        for (const entry of readdirSync('/proc')) {
            if (!/^\d+$/.test(entry)) continue;
            const pid = Number(entry);
            if (!pid || pid === process.pid) continue;
            try {
                const cmdline = readFileSync(`/proc/${entry}/cmdline`, 'utf8');
                if (cmdline.includes('chromium') && cmdline.includes(marker)) {
                    process.kill(pid, 'SIGKILL');
                }
            } catch {
                // Process already exited or unreadable.
            }
        }
    } catch {
        // Ignore /proc scan errors.
    }
    for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
        try {
            rmSync(join(profileDir, name), { force: true });
        } catch {
            // Ignore lock cleanup errors.
        }
    }
}

let sendQueue = Promise.resolve();
let queuedSends = 0;
let browserSession;
let browserClosing = Promise.resolve();
let browserMaintenance;
let selfEchoTimer;
let selfEchoBusy = false;
let selfEchoRuntime = null;
let selfEchoStartMs = null;
let selfEchoCursorMs = null;

function rememberBounded(set, id) {
    if (!id) return;
    set.add(String(id));
    while (set.size > maxTrackedIds) {
        const oldest = set.values().next().value;
        set.delete(oldest);
    }
}

export function createSelfEchoTracker() {
    const sentIds = new Set();
    const seenIds = new Set();
    const inFlight = [];

    function prune(now = Date.now()) {
        for (let i = inFlight.length - 1; i >= 0; i -= 1) {
            if (inFlight[i].consumed || inFlight[i].expiresAt <= now) {
                inFlight.splice(i, 1);
            }
        }
    }

    return {
        markInFlight(thread, text, now = Date.now()) {
            prune(now);
            const token = {
                thread: String(thread),
                text: normalizeText(text),
                expiresAt: now + inFlightTtlMs,
                consumed: false,
            };
            inFlight.push(token);
            return token;
        },
        markBotSent(msgId, token) {
            if (msgId) rememberBounded(sentIds, msgId);
            if (token) token.consumed = true;
        },
        markSeen(msgId) {
            if (msgId) rememberBounded(seenIds, msgId);
        },
        releaseToken(token, now = Date.now()) {
            if (token && !token.consumed) {
                token.expiresAt = Math.min(token.expiresAt, now + 20 * 1000);
            }
        },
        acceptSelfMessage(thread, msgId, text, prefix = '', now = Date.now()) {
            prune(now);
            const id = String(msgId);
            if (!id || seenIds.has(id) || sentIds.has(id)) return null;
            const normalized = normalizeText(text);
            const matchIndex = inFlight.findIndex(
                item => !item.consumed && item.thread === String(thread) && item.text === normalized,
            );
            if (matchIndex !== -1) {
                inFlight[matchIndex].consumed = true;
                rememberBounded(sentIds, id);
                rememberBounded(seenIds, id);
                return null;
            }
            rememberBounded(seenIds, id);
            if (prefix) {
                if (!normalized.startsWith(prefix)) return null;
                const stripped = normalizeText(normalized.slice(prefix.length));
                return stripped || null;
            }
            return normalized || null;
        },
    };
}

const selfTracker = createSelfEchoTracker();

function closeSession() {
    if (!browserSession) return;
    const session = browserSession;
    browserSession = undefined;
    browserClosing = browserClosing.catch(() => {}).then(async () => {
        if (!session.browser) {
            await withTimeout(session.ready.catch(() => {}), 2000, 'browser_ready_wait_timeout').catch(() => {});
        }
        let closedCleanly = false;
        if (session.browser) {
            try {
                await withTimeout(session.browser.close(), browserCloseTimeoutMs, 'browser_close_timeout');
                closedCleanly = true;
            } catch (error) {
                console.warn('[douyin-web] Browser close failed:', error?.message || error?.name);
            }
        }
        if (!closedCleanly) {
            console.warn('[douyin-web] Force-killing unresponsive Chromium for profile');
            forceKillProfileChromium();
        }
    });
}

function groupSession(route, anchors) {
    const key = JSON.stringify([route.account, route.accountName, route.publicId, route.thread,
        route.senderUid, route.group, route.groupMarker]);
    if (browserSession?.key !== key) closeSession();
    if (!browserSession) {
        const session = { key, expiresAt: 0, createdAt: Date.now() };
        session.ready = browserClosing.then(async () => {
            session.browser = await withTimeout(launchProfile(), browserLaunchTimeoutMs, 'browser_launch_timeout');
            session.browser.once('close', () => {
                if (browserSession === session) closeSession();
            });
            const page = session.browser.pages()[0] ?? await session.browser.newPage();
            return { page };
        });
        browserSession = session;
    }
    const session = browserSession;
    if (Date.now() >= session.expiresAt) {
        session.expiresAt = Date.now() + browserIdentityMs;
        session.ready = session.ready.then(async ({ page }) => {
            const verifiedHeader = await withTimeout(
                verifyGroup(page, route, anchors),
                browserVerifyTimeoutMs,
                'browser_verify_timeout',
            );
            console.info('[douyin-web] Persistent group page ready');
            return { page, verifiedHeader };
        });
    }
    return session;
}

async function maintainGroupBrowser(account) {
    try {
        const settings = await readRoute();
        if (queuedSends > 0) return;
        if (!permitsMessage(settings, account, settings?.thread ?? null, 'group')) {
            closeSession();
            return;
        }
        if (browserSession && Date.now() - browserSession.createdAt >= browserMaxAgeMs) {
            console.info('[douyin-web] Recycling idle browser session');
            closeSession();
        }
        const route = requireRoute(settings);
        const receipts = openReceipts(route);
        let anchors;
        try {
            anchors = receipts.recentAnchors(10, route.thread);
        } finally {
            receipts.close();
        }
        const session = groupSession(route, anchors);
        try {
            const { page } = await withTimeout(session.ready, browserReadyTimeoutMs, 'browser_maintain_timeout');
            if (page.isClosed() && queuedSends === 0 && browserSession === session) closeSession();
        } catch (error) {
            if (queuedSends === 0 && browserSession === session) closeSession();
            console.warn('[douyin-web] Persistent group page unavailable:', error?.message || error?.name);
        }
    } catch (error) {
        console.warn('[douyin-web] Persistent group check skipped:', error?.message || error?.name);
    }
}

export function buildSelfEchoEvent(target, message, selfEcho, projection) {
    const createId = projection?.createId;
    if (typeof createId !== 'function') return null;
    const isGroup = target.kind === 'group';
    const senderUid = isGroup
        ? (selfEcho.senderUid || target.thread)
        : target.peerUid;
    if (!senderUid) return null;
    const sceneSource = isGroup ? target.thread : target.peerUid;
    const senderName = selfEcho.senderName || '本人';
    const eventId = `self:${message.id}`;
    return {
        id: createId(eventId),
        timestamp: message.createTime,
        type: 'message',
        platform: 'douyin',
        bot_id: projection.botId,
        raw_event: { source: 'self-echo', msgId: message.id, threadId: target.thread },
        message_type: isGroup ? 'group' : 'private',
        scene_id: createId(sceneSource),
        sender: { id: createId(senderUid), name: senderName },
        ...(isGroup ? { group: { id: createId(target.thread), name: target.name } } : {}),
        message: [{ type: 'text', data: { text: message.text } }],
        raw_message: message.text,
        message_id: createId(eventId),
        extensions: {
            douyin: {
                thread_id: target.thread,
                message_type: 7,
                self_echo: true,
            },
        },
    };
}

export function matchesTriggerKeywords(text, keywords, isMentionMe = false) {
    if (isMentionMe) return true;
    const list = normalizeTriggerKeywords(keywords);
    if (!list.length) return true;
    const normalized = String(text ?? '').replace(/＠/g, '@');
    return list.some(keyword => normalized.includes(keyword));
}

export function applyOutgoingPrefix(text, prefix = '') {
    const tag = typeof prefix === 'string' ? prefix.replace(/[\r\n]/g, '').trim() : '';
    if (!tag || text.startsWith(tag)) return text;
    return `${tag}${text}`;
}

async function pollSelfEcho(account) {
    if (selfEchoBusy || !selfEchoRuntime?.dispatchMessage || !selfEchoRuntime?.getProjection) return;
    selfEchoBusy = true;
    let receipts;
    try {
        const settings = await readRoute();
        if (!settings || settings.enabled !== true || settings.account !== account) return;
        const route = requireRoute(settings);
        if (!route.selfEcho.enabled) return;

        receipts = openReceipts(route);
        if (selfEchoCursorMs === null) {
            selfEchoStartMs = Math.max(Date.now(), receipts.latestCreateTime() + 1);
            selfEchoCursorMs = selfEchoStartMs;
            for (const target of route.targets) {
                for (const row of receipts.listSelfTextSince(target.thread, Math.max(0, selfEchoStartMs - 60000))) {
                    selfTracker.markSeen(row.id);
                }
            }
            return;
        }

        const sinceMs = Math.max(0, selfEchoCursorMs - 10000);
        let maxCreateTime = selfEchoCursorMs;
        const pending = [];

        for (const target of route.targets) {
            const rows = receipts.listSelfTextSince(target.thread, sinceMs);
            for (const row of rows) {
                if (row.createTime > maxCreateTime) maxCreateTime = row.createTime;
                if (row.createTime < selfEchoStartMs) continue;
                const acceptedText = selfTracker.acceptSelfMessage(
                    target.thread,
                    row.id,
                    row.text,
                    route.selfEcho.prefix,
                );
                if (!acceptedText) continue;
                if (route.outgoingPrefix && acceptedText.startsWith(route.outgoingPrefix)) {
                    continue;
                }
                if (target.kind === 'private' && target.requireTrigger !== false
                    && !matchesTriggerKeywords(acceptedText, route.triggerKeywords, false)) {
                    continue;
                }
                pending.push({ target, message: { ...row, text: acceptedText } });
            }
        }
        selfEchoCursorMs = maxCreateTime;
        receipts.close();
        receipts = undefined;

        for (const item of pending) {
            const projection = selfEchoRuntime.getProjection();
            const event = buildSelfEchoEvent(item.target, item.message, route.selfEcho, projection);
            if (!event) continue;
            console.info('[douyin-web] Dispatching self-echo message:', {
                kind: item.target.kind,
                thread: item.target.thread,
                msgId: item.message.id,
                textLen: item.message.text.length,
            });
            await selfEchoRuntime.dispatchMessage(event);
        }
    } catch (error) {
        console.warn('[douyin-web] Self-echo poll failed:', error?.message || error);
    } finally {
        receipts?.close();
        selfEchoBusy = false;
    }
}

export function startGroupBrowser(account, runtime) {
    if (account !== isolatedAlias()) return;
    if (runtime) selfEchoRuntime = runtime;
    if (!browserMaintenance) {
        void maintainGroupBrowser(account);
        browserMaintenance = setInterval(() => void maintainGroupBrowser(account), 30000);
        browserMaintenance.unref();
    }
    if (selfEchoRuntime && !selfEchoTimer) {
        void pollSelfEcho(account);
        selfEchoTimer = setInterval(() => void pollSelfEcho(account), 1200);
        selfEchoTimer.unref();
    }
}

export async function prepareIncomingMessage(account, event) {
    if (account !== isolatedAlias() || !Array.isArray(event.message)) return event;
    const message = await Promise.all(event.message.map(async segment => {
        if (segment.type !== 'image' || !segment.data?.douyin?.skey) return segment;
        const image = await decodeIncomingImage(segment.data.douyin);
        if (!image) return { type: 'text', data: { text: '[图片暂时无法读取]' } };
        return { type: 'image', data: { file: image, url: image } };
    }));
    return { ...event, message };
}

export function findAllowedTarget(settings, { sceneType = 'group', thread = null, peerUid = null } = {}) {
    const targets = listAllowedTargets(settings);
    if (!targets.length) return null;
    if (sceneType === 'group') {
        if (!thread) return null;
        return targets.find(t => t.kind === 'group' && t.thread === thread) ?? null;
    }
    if (sceneType === 'private' || sceneType === 'direct') {
        return targets.find(t => t.kind === 'private'
            && ((peerUid && t.peerUid === peerUid) || (thread && t.thread === thread))) ?? null;
    }
    return null;
}

export async function allowIncoming(account, thread, isGroup, senderUid = null, text = '', isMentionMe = false) {
    try {
        const settings = await readRoute();
        const sceneType = isGroup ? 'group' : 'private';
        if (!permitsMessage(
            settings,
            account,
            thread || null,
            sceneType,
            isGroup ? null : (senderUid || null),
        )) {
            return false;
        }
        if (!isGroup && account === isolatedAlias()) {
            const target = findAllowedTarget(settings, {
                sceneType: 'private',
                thread: thread || null,
                peerUid: senderUid || null,
            });
            const keywords = normalizeTriggerKeywords(settings?.triggerKeywords);
            if (target?.requireTrigger !== false && keywords.length
                && !matchesTriggerKeywords(text, keywords, isMentionMe)) {
                return false;
            }
        }
        return true;
    } catch (error) {
        console.warn('[douyin-web] Incoming route check failed:', error?.message || error);
        return false;
    }
}

export function permitsMessage(settings, account, thread, sceneType = 'group', peerUid = null) {
    const target = findAllowedTarget(settings, { sceneType, thread, peerUid });
    if (account === isolatedAlias()) return Boolean(target && settings.account === account);
    return !target;
}

function enqueueSend(task) {
    if (queuedSends >= maxSendQueueDepth) {
        return Promise.reject(new Error('cloud_sender_busy'));
    }
    queuedSends += 1;
    const run = sendQueue.catch(() => {}).then(task);
    sendQueue = run.catch(() => {}).finally(() => {
        queuedSends = Math.max(0, queuedSends - 1);
    });
    return run;
}

async function sendViaBrowser(route, target, text, image) {
    let receipts;
    const retryablePreSubmit = new Set([
        'editor_has_draft',
        'message_editor_not_focused',
        'editor_text_not_inserted',
        'group_binding_not_verified',
        'conversation_binding_not_verified',
        'conversation_changed',
    ]);
    let inFlightToken = null;
    try {
        receipts = openReceipts(route);
        const groupAnchors = receipts.recentAnchors(10, route.thread);
        const targetAnchors = target.thread === route.thread
            ? groupAnchors : receipts.recentAnchors(10, target.thread);
        const submit = image ? submitImage : submitText;
        let digest;
        let baseline;
        let submitDiag = null;
        let submittedAt;
        let attempt = 0;

        for (; attempt < 2; attempt += 1) {
            let source = groupSession(route, groupAnchors);
            const warmed = await withTimeout(source.ready, browserReadyTimeoutMs, 'browser_ready_timeout').catch(() => null);
            if (!warmed) {
                closeSession();
                source = groupSession(route, groupAnchors);
            }
            const { page, verifiedHeader } = warmed
                ?? await withTimeout(source.ready, browserReadyTimeoutMs, 'browser_ready_timeout');
            baseline = undefined;
            submitDiag = null;
            inFlightToken = null;
            let submissionStarted = false;
            const controller = new AbortController();
            try {
                submittedAt = await withTimeout(submit(page, route, image ?? text, {
                    target,
                    anchors: targetAnchors,
                    verifiedHeader,
                    allowInPageSwitch: true,
                    signal: controller.signal,
                    beforeClick: file => {
                        baseline = receipts.snapshot(target.thread, image ? Date.now() : undefined);
                        if (image) {
                            if (!baseline) throw new Error('image_receipt_baseline_unavailable');
                            digest = createHash('md5').update(file.buffer).digest('hex');
                        }
                        submissionStarted = true;
                        if (!image) inFlightToken = selfTracker.markInFlight(target.thread, text);
                    },
                    onSubmitDiag: diag => {
                        submitDiag = diag;
                    },
                }), browserSubmitTimeoutMs, 'browser_submit_timeout');
                break;
            } catch (error) {
                controller.abort();
                if (inFlightToken) {
                    selfTracker.releaseToken(inFlightToken);
                    inFlightToken = null;
                }
                const canRetry = attempt === 0 && !submissionStarted && (
                    retryablePreSubmit.has(error?.message)
                    || error?.message === 'browser_submit_timeout'
                    || error?.name === 'TimeoutError'
                );
                closeSession();
                if (!canRetry) throw error;
                console.warn('[douyin-web] Retrying send on fresh page after pre-submit error:', error?.message || error?.name);
            }
        }

        const receiptWaitMs = 12000;
        const deadline = Date.now() + receiptWaitMs;
        do {
            const result = image
                ? receipts.findImage(digest, submittedAt, baseline, target.thread)
                : receipts.find(text, submittedAt, baseline, target.thread);
            if (result.state === 'restricted') {
                selfTracker.markBotSent(result.id, inFlightToken);
                throw new Error('group_visibility_restricted');
            }
            if (result.state === 'accepted') {
                selfTracker.markBotSent(result.id, inFlightToken);
                return result.id;
            }
            await sleep(500);
        } while (Date.now() < deadline);
        selfTracker.releaseToken(inFlightToken);
        console.warn('[douyin-web] Delivery receipt timeout:', {
            kind: target.kind,
            ...(image ? { imageBytes: image.buffer.length } : { textLen: text.length }),
            waitedMs: Date.now() - submittedAt,
            attempt,
            ...(submitDiag ?? {}),
        });
        throw new Error('group_delivery_unknown');
    } catch (error) {
        if (inFlightToken) selfTracker.releaseToken(inFlightToken);
        closeSession();
        throw error;
    } finally {
        receipts?.close();
    }
}

export async function trySendGroupMessage(account, sceneSource, message, sceneType = 'group') {
    const kind = (sceneType === 'private' || sceneType === 'direct')
        ? 'private' : (sceneType === 'group' ? 'group' : '');
    const threadArg = kind === 'group' ? sceneSource : null;
    const peerArg = kind === 'private' ? sceneSource : null;

    const settings = await readRoute();
    if (!permitsMessage(settings, account, threadArg, kind, peerArg)) {
        throw new Error('douyin_conversation_not_allowed');
    }
    if (account !== isolatedAlias()) return null;
    const route = requireRoute(settings);
    const target = findAllowedTarget(route, { sceneType: kind, thread: threadArg, peerUid: peerArg });
    if (!target) throw new Error('douyin_conversation_not_allowed');

    if (Array.isArray(message) && message.length === 1 && message[0]?.type === 'image') {
        const image = decodeOutgoingImage(message[0]);
        return enqueueSend(() => sendViaBrowser(route, target, null, image));
    }
    const text = applyOutgoingPrefix(classifyText(message), route.outgoingPrefix);
    return enqueueSend(() => sendViaBrowser(route, target, text));
}
