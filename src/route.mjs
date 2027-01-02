import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { browserState, isolatedAlias, listAllowedTargets, normalizeTriggerKeywords, normalizeUserAliases, readRoute, requireRoute } from './config.mjs';
import { classifyText, normalizeText } from './text.mjs';
import { openReceipts } from './receipt.mjs';
import {
    captureBlockerScreenshot,
    launchProfile,
    openPinnedGroupOnChat,
    submitImage,
    submitText,
} from './browser.mjs';
import { decodeIncomingEmojiImage, decodeIncomingImage, decodeOutgoingImage } from './image.mjs';

export { isolatedAccountDir } from './adapter-patch.mjs';

const browserLaunchTimeoutMs = 30 * 1000;
const browserVerifyTimeoutMs = 35 * 1000;
const browserReadyTimeoutMs = browserLaunchTimeoutMs + browserVerifyTimeoutMs;
const browserSubmitTimeoutMs = 45 * 1000;
const browserCloseTimeoutMs = 5 * 1000;
const defaultIdleTimeoutMs = 12 * 60 * 1000;
const defaultRestrictedCooldownMs = 2 * 60 * 1000;
const defaultImageMinIntervalMs = 60 * 1000;
const defaultImageMaxIntervalMs = 120 * 1000;
const defaultImage7523CooldownMs = 10 * 60 * 1000;
const sendPaceMinMs = 1500;
const sendPaceMaxMs = 2500;
const receiptPollDelaysMs = [50, 80, 120, 180, 250, 400];
const maxSendQueueDepth = 20;
const maxTrackedIds = 1000;
const inFlightTtlMs = 45 * 1000;

function getIdleTimeoutMs() {
    const raw = Number(process.env.DOUYIN_IDLE_TIMEOUT_MS);
    return Number.isFinite(raw) && raw >= 60 * 1000 ? raw : defaultIdleTimeoutMs;
}

function getRestrictedCooldownMs() {
    const raw = Number(process.env.DOUYIN_7523_COOLDOWN_MS);
    return Number.isFinite(raw) && raw >= 5 * 1000 ? raw : defaultRestrictedCooldownMs;
}

function getImageIntervalRangeMs() {
    const rawMin = Number(process.env.DOUYIN_IMAGE_MIN_INTERVAL_MS);
    const rawMax = Number(process.env.DOUYIN_IMAGE_MAX_INTERVAL_MS);
    const minMs = Number.isFinite(rawMin) && rawMin >= 0 ? rawMin : defaultImageMinIntervalMs;
    const maxMs = Number.isFinite(rawMax) && rawMax >= minMs ? rawMax : Math.max(minMs, defaultImageMaxIntervalMs);
    return { minMs, maxMs };
}

function getImage7523CooldownMs() {
    const raw = Number(process.env.DOUYIN_IMAGE_7523_COOLDOWN_MS);
    return Number.isFinite(raw) && raw >= 5 * 1000 ? raw : defaultImage7523CooldownMs;
}

export function createImageIntervalGate({
    now = () => Date.now(),
    random = Math.random,
    rangeMs = () => getImageIntervalRangeMs(),
} = {}) {
    let nextAllowedAt = 0;
    return {
        check(current = now()) {
            const remainingMs = Math.max(0, nextAllowedAt - current);
            return { allowed: remainingMs === 0, remainingMs, nextAllowedAt };
        },
        record(baseTime = now()) {
            const { minMs, maxMs } = rangeMs();
            const r = Math.min(1, Math.max(0, Number(random()) || 0));
            const gapMs = minMs + Math.floor(r * (maxMs - minMs + 1));
            nextAllowedAt = Math.max(nextAllowedAt, baseTime + gapMs);
            return { nextAllowedAt, gapMs };
        },
        cooldown(durationMs, baseTime = now()) {
            const gapMs = Math.max(0, Number(durationMs) || 0);
            nextAllowedAt = Math.max(nextAllowedAt, baseTime + gapMs);
            return { nextAllowedAt, gapMs };
        },
        reset() {
            nextAllowedAt = 0;
        },
    };
}

const imageIntervalGate = createImageIntervalGate();

export function computeSendPaceDelayMs({
    isImage = false,
    lastSendFinishedAt = 0,
    now = Date.now(),
    random = Math.random,
} = {}) {
    if (!Number.isFinite(lastSendFinishedAt) || lastSendFinishedAt <= 0) return 0;
    const elapsed = Math.max(0, now - lastSendFinishedAt);
    if (!isImage && elapsed >= sendPaceMaxMs) return 0;
    const r = Math.min(1, Math.max(0, Number(random()) || 0));
    const targetGap = sendPaceMinMs + Math.floor(r * (sendPaceMaxMs - sendPaceMinMs + 1));
    return Math.max(0, targetGap - elapsed);
}

export function createCircuitBreaker({
    now = () => Date.now(),
    restrictedCooldownMs = () => getRestrictedCooldownMs(),
} = {}) {
    let state = { open: false, reason: null, trippedAt: null, cooldownUntil: null, screenshot: null };
    const maybeAutoRecover = () => {
        if (state.open && state.cooldownUntil != null && now() >= state.cooldownUntil) {
            const prevReason = state.reason;
            state = { open: false, reason: null, trippedAt: null, cooldownUntil: null, screenshot: null };
            console.info(`[douyin-web] ${prevReason} cooldown expired; resuming sending automatically`);
        }
    };
    return {
        isOpen() {
            maybeAutoRecover();
            return state.open;
        },
        status() {
            maybeAutoRecover();
            const remainingMs = state.open && state.cooldownUntil != null
                ? Math.max(0, state.cooldownUntil - now())
                : null;
            return { ...state, remainingMs };
        },
        trip(reason, screenshot = null) {
            const trippedAt = now();
            const normalized = String(reason || 'UNKNOWN');
            const cooldownUntil = normalized === '7523_RESTRICTED'
                ? trippedAt + restrictedCooldownMs()
                : null;
            state = {
                open: true,
                reason: normalized,
                trippedAt,
                cooldownUntil,
                screenshot,
            };
            if (cooldownUntil != null) {
                console.warn('[douyin-web] 7523 cooldown active (auto-resume in 2m):', {
                    ...state,
                    resumeAt: new Date(cooldownUntil).toISOString(),
                });
            } else {
                console.error('[douyin-web] CIRCUIT BREAKER TRIPPED (sending paused):', state);
            }
            return state;
        },
        reset() {
            state = { open: false, reason: null, trippedAt: null, cooldownUntil: null, screenshot: null };
        },
    };
}

const circuitBreaker = createCircuitBreaker();

export function getCircuitBreakerStatus() {
    return circuitBreaker.status();
}

export function resetCircuitBreaker() {
    circuitBreaker.reset();
}

export function receiptPollDelay(attempt) {
    return receiptPollDelaysMs[Math.min(Math.max(0, attempt), receiptPollDelaysMs.length - 1)];
}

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
let lastSendFinishedAt = 0;
let browserSession;
let browserClosing = Promise.resolve();
let idleSleepTimer = null;
let prewarmInFlight = false;
let selfEchoRuntime = null;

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

function clearIdleTimer() {
    if (idleSleepTimer) {
        clearTimeout(idleSleepTimer);
        idleSleepTimer = null;
    }
}

function touchIdleTimer() {
    clearIdleTimer();
    const timeoutMs = getIdleTimeoutMs();
    idleSleepTimer = setTimeout(() => {
        idleSleepTimer = null;
        if (queuedSends > 0) {
            touchIdleTimer();
            return;
        }
        if (browserSession) {
            console.info('[douyin-web] Idle timeout reached; closing browser to release memory');
            closeSession();
        }
    }, timeoutMs);
    idleSleepTimer.unref?.();
}

function closeSession() {
    clearIdleTimer();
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

function targetStampKey(target) {
    return `${target.kind}:${target.thread}:${target.name}`;
}

function groupSession(route, anchors, initialTarget = null) {
    const key = JSON.stringify([route.account, route.accountName, route.publicId, route.thread,
        route.senderUid, route.group, route.groupMarker]);
    if (browserSession?.key !== key) closeSession();
    if (!browserSession) {
        const defaultTarget = initialTarget ?? {
            kind: 'group',
            thread: route.thread,
            name: route.group,
            marker: route.groupMarker ?? '',
        };
        const session = {
            key,
            createdAt: Date.now(),
            verifiedTargets: new Set(),
            page: null,
        };
        session.ready = browserClosing.then(async () => {
            session.browser = await withTimeout(
                launchProfile({ blockResources: true }),
                browserLaunchTimeoutMs,
                'browser_launch_timeout',
            );
            session.browser.once('close', () => {
                if (browserSession === session) {
                    console.warn('[douyin-web] Browser context closed unexpectedly; clearing session');
                    closeSession();
                }
            });
            const underlying = session.browser.browser?.();
            underlying?.once('disconnected', () => {
                if (browserSession === session) {
                    console.warn('[douyin-web] Browser disconnected; clearing session');
                    closeSession();
                }
            });
            const page = session.browser.pages()[0] ?? await session.browser.newPage();
            session.page = page;
            page.once('close', () => {
                if (browserSession === session) {
                    console.warn('[douyin-web] Chat page closed; invalidating session');
                    closeSession();
                }
            });
            const verifiedHeader = await withTimeout(
                openPinnedGroupOnChat(page, route, anchors, defaultTarget),
                browserVerifyTimeoutMs,
                'browser_verify_timeout',
            );
            session.verifiedTargets.add(targetStampKey(defaultTarget));
            touchIdleTimer();
            console.info('[douyin-web] On-demand chat page verified and ready:', {
                target: defaultTarget.name,
                kind: defaultTarget.kind,
                warmMs: Date.now() - session.createdAt,
            });
            return { page, verifiedHeader, session };
        });
        browserSession = session;
    }
    touchIdleTimer();
    return browserSession;
}

export async function prewarmBrowser(account, targetHint = null) {
    if (account !== isolatedAlias()) return;
    if (circuitBreaker.isOpen() || prewarmInFlight || browserSession) return;
    prewarmInFlight = true;
    let receipts;
    try {
        const settings = await readRoute();
        if (!settings || settings.enabled !== true || settings.account !== account) return;
        const route = requireRoute(settings);
        const target = targetHint ?? {
            kind: 'group',
            thread: route.thread,
            name: route.group,
            marker: route.groupMarker ?? '',
        };
        receipts = openReceipts(route);
        const anchors = receipts.recentAnchors(10, target.thread);
        receipts.close();
        receipts = undefined;

        const session = groupSession(route, anchors, target);
        await withTimeout(session.ready, browserReadyTimeoutMs, 'browser_prewarm_timeout');
    } catch (error) {
        const code = error?.code || error?.message;
        if (code === 'RISK_CONTROL' || code === 'NEED_LOGIN') {
            const shot = browserSession?.page
                ? await captureBlockerScreenshot(browserSession.page, 'last-blocker.png')
                : null;
            circuitBreaker.trip(code, shot);
        } else {
            console.warn('[douyin-web] Parallel prewarm failed:', error?.message || error?.name);
        }
        closeSession();
    } finally {
        receipts?.close();
        prewarmInFlight = false;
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

export function startGroupBrowser(account, runtime) {
    if (account !== isolatedAlias()) return;
    if (runtime) selfEchoRuntime = runtime;
    console.info('[douyin-web] On-demand browser mode active (no idle Chromium, no background polling)');
}

function parseReferenceHint(rawEvent) {
    const rawHint = rawEvent?.referenceInfo?.hint;
    let hint = rawHint;
    if (typeof rawHint === 'string') {
        try {
            hint = JSON.parse(rawHint);
        } catch {
            hint = null;
        }
    }
    if (!hint || typeof hint !== 'object') return { nickname: '', text: '' };
    const nickname = typeof hint.nickname === 'string' ? hint.nickname.trim() : '';
    let text = typeof hint.content === 'string' ? hint.content.trim() : '';
    if (!text && typeof hint.refmsg_content === 'string') {
        try {
            const ref = JSON.parse(hint.refmsg_content);
            if (typeof ref?.text === 'string') text = ref.text.trim();
        } catch {
            // Ignore malformed nested refmsg_content.
        }
    }
    return { nickname, text };
}

export function resolveUserAlias(aliases, ...candidates) {
    if (!aliases || typeof aliases !== 'object') return '';
    for (const candidate of candidates) {
        if (candidate === null || candidate === undefined) continue;
        const values = typeof candidate === 'object'
            ? [candidate.source, candidate.string, candidate.number]
            : [candidate];
        for (const value of values) {
            if (value === null || value === undefined) continue;
            const key = String(value).trim();
            if (key && typeof aliases[key] === 'string' && aliases[key].trim()) {
                return aliases[key].trim();
            }
        }
    }
    return '';
}

function normalizeReplySegment(segment, rawEvent, aliases = null) {
    const data = segment.data ?? {};
    const idObj = data.id ?? data.message_id;
    const rawId = (idObj && typeof idObj === 'object')
        ? (idObj.number ?? idObj.string ?? '')
        : (idObj ?? '');
    const idStr = String(rawId).trim();
    const hint = parseReferenceHint(rawEvent);
    let nickname = hint.nickname;
    if (!nickname || /^\d+$/.test(nickname)) {
        const mapped = resolveUserAlias(aliases, rawEvent?.referenceInfo?.senderUid, nickname);
        if (mapped) nickname = mapped;
    }
    const { text } = hint;
    if (/^-?\d+$/.test(idStr)) {
        return {
            type: 'reply',
            data: {
                id: idStr,
                ...(nickname ? { sender_nickname: nickname } : {}),
                ...(text ? { message_str: text, text } : {}),
            },
        };
    }
    if (text) {
        return {
            type: 'text',
            data: { text: nickname ? `[引用 ${nickname}: ${text}] ` : `[引用: ${text}] ` },
        };
    }
    return null;
}

export async function allowIncomingNotice(account, event) {
    try {
        if (event?.type === 'message.update') return false;
        if (account !== isolatedAlias()) return true;
        const settings = await readRoute();
        if (!settings || settings.enabled !== true || settings.account !== account) return false;
        const isGroup = event?.conversationType === 2 || Boolean(event?.group?.groupId);
        const thread = String(event?.conversationId ?? event?.group?.groupId ?? '').trim();
        const peerUid = String(event?.peerUid ?? event?.message?.senderUid ?? '').trim();
        if (!thread && !peerUid) return false;
        return permitsMessage(
            settings,
            account,
            isGroup ? (thread || null) : null,
            isGroup ? 'group' : 'private',
            isGroup ? null : (peerUid || null),
        );
    } catch (error) {
        console.warn('[douyin-web] Incoming notice check failed:', error?.message || error);
        return false;
    }
}

export function formatDouyinShareMessage(rawEvent) {
    if (!rawEvent || typeof rawEvent !== 'object') return '';
    const msgType = Number(rawEvent.msgType);
    const rawContent = rawEvent.rawContent ?? rawEvent.content;
    let parsed = null;
    if (rawContent && typeof rawContent === 'object') {
        parsed = rawContent;
    } else if (typeof rawContent === 'string' && rawContent.trim().startsWith('{')) {
        try {
            parsed = JSON.parse(rawContent);
        } catch {
            parsed = null;
        }
    }
    if (!parsed || typeof parsed !== 'object') return '';

    const aweType = Number(parsed.aweType);
    if (msgType === 105 || aweType === 10500 || (typeof parsed.comment_id === 'string' && parsed.comment_id)) {
        const videoTitle = typeof parsed.aweme_title === 'string'
            ? parsed.aweme_title.replace(/\s+/g, ' ').trim() : '';
        const commentUser = typeof parsed.comment_user_name === 'string'
            ? parsed.comment_user_name.replace(/\s+/g, ' ').trim() : '';
        const commentText = typeof parsed.comment === 'string'
            ? parsed.comment.replace(/\s+/g, ' ').trim() : '';
        const meta = [
            videoTitle ? `视频: ${videoTitle}` : '',
            commentUser ? `评论者: ${commentUser}` : '',
        ].filter(Boolean).join(', ');
        const body = commentText || '[图片/表情评论]';
        return meta ? `[分享抖音评论(${meta}): ${body}]` : `[分享抖音评论: ${body}]`;
    }

    if (msgType === 8 || msgType === 77 || (typeof parsed.content_title === 'string' && parsed.awemeType !== undefined)) {
        const author = typeof parsed.content_name === 'string'
            ? parsed.content_name.replace(/\s+/g, ' ').trim() : '';
        const title = typeof parsed.content_title === 'string'
            ? parsed.content_title.replace(/\s+/g, ' ').trim() : '';
        const kind = msgType === 77 ? '分享抖音图文/视频' : '分享抖音视频';
        const body = title || '无标题';
        return author ? `[${kind}(作者: ${author}): ${body}]` : `[${kind}: ${body}]`;
    }

    return '';
}

export async function prepareIncomingMessage(account, event, options = {}) {
    if (account !== isolatedAlias() || !Array.isArray(event.message)) return event;
    let aliasMap = {};
    if (options && Object.prototype.hasOwnProperty.call(options, 'aliases')) {
        aliasMap = normalizeUserAliases(options.aliases);
    } else {
        try {
            const settings = await readRoute();
            aliasMap = normalizeUserAliases(settings?.userAliases, settings?.privatePeers);
        } catch {
            aliasMap = {};
        }
    }

    let sender = event.sender;
    if (sender && typeof sender === 'object') {
        const currentName = typeof sender.name === 'string' ? sender.name.trim() : '';
        if (!currentName || /^\d+$/.test(currentName)) {
            const resolved = resolveUserAlias(
                aliasMap,
                event.raw_event?.senderUid,
                sender.id,
                currentName,
            );
            if (resolved) {
                sender = { ...sender, name: resolved };
            }
        }
    }

    const shareSummary = formatDouyinShareMessage(event.raw_event);
    if (shareSummary) {
        return {
            ...event,
            ...(sender !== event.sender ? { sender } : {}),
            message: [{ type: 'text', data: { text: shareSummary } }],
        };
    }

    const mapped = await Promise.all(event.message.map(async segment => {
        if (!segment || typeof segment !== 'object') return segment;
        if (segment.type === 'at') {
            const data = segment.data ?? {};
            const currentAtName = typeof data.name === 'string' ? data.name.trim() : '';
            if (!currentAtName || /^\d+$/.test(currentAtName)) {
                const resolved = resolveUserAlias(
                    aliasMap,
                    data.qq,
                    data.user_id,
                    data.id,
                    data.target,
                );
                if (resolved) {
                    return { ...segment, data: { ...data, name: resolved } };
                }
            }
            return segment;
        }
        if (segment.type === 'reply') {
            return normalizeReplySegment(segment, event.raw_event, aliasMap);
        }
        if (segment.type === 'image') {
            if (segment.data?.douyin?.skey) {
                const image = await decodeIncomingImage(segment.data.douyin);
                if (!image) return { type: 'text', data: { text: '[图片暂时无法读取]' } };
                return { type: 'image', data: { file: image, url: image } };
            }
            const rawFile = typeof segment.data?.file === 'string' ? segment.data.file.trim() : '';
            if (!rawFile || !/^(https?:\/\/|data:|base64:\/\/)/i.test(rawFile)) {
                const emojiImg = await decodeIncomingEmojiImage(
                    event.raw_event?.rawContent ?? event.raw_event?.content,
                );
                if (emojiImg) {
                    return { type: 'image', data: { file: emojiImg, url: emojiImg } };
                }
                return { type: 'text', data: { text: '[表情]' } };
            }
        }
        return segment;
    }));
    return {
        ...event,
        ...(sender !== event.sender ? { sender } : {}),
        message: mapped.filter(Boolean),
    };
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
        const target = findAllowedTarget(settings, {
            sceneType,
            thread: thread || null,
            peerUid: isGroup ? null : (senderUid || null),
        });
        if (!isGroup && account === isolatedAlias()) {
            const keywords = normalizeTriggerKeywords(settings?.triggerKeywords);
            if (target?.requireTrigger !== false && keywords.length
                && !matchesTriggerKeywords(text, keywords, isMentionMe)) {
                return false;
            }
        }
        if (account === isolatedAlias() && target && settings?.enabled === true) {
            if (browserSession) {
                touchIdleTimer();
            } else if (!circuitBreaker.isOpen()) {
                void prewarmBrowser(account, target);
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
        const sendStartedAt = Date.now();
        let paceWaitMs = 0;
        let readyMs = 0;
        let submitMs = 0;
        let digest;
        let baseline;
        let submitDiag = null;
        let submittedAt;
        let attempt = 0;

        if (circuitBreaker.isOpen()) {
            throw new Error('circuit_breaker_open:' + circuitBreaker.status().reason);
        }
        if (image) {
            const gate = imageIntervalGate.check(sendStartedAt);
            if (!gate.allowed) {
                console.info('[douyin-web] Skipping image during 1-2m interval cooldown:', {
                    target: target.name,
                    remainingMs: gate.remainingMs,
                    nextAllowedAt: new Date(gate.nextAllowedAt).toISOString(),
                });
                return `douyin-image-throttled:${sendStartedAt}`;
            }
        }
        paceWaitMs = computeSendPaceDelayMs({
            isImage: Boolean(image),
            lastSendFinishedAt,
            now: Date.now(),
        });
        if (paceWaitMs > 0) {
            await sleep(paceWaitMs);
        }

        for (; attempt < 2; attempt += 1) {
            if (circuitBreaker.isOpen()) {
                throw new Error('circuit_breaker_open:' + circuitBreaker.status().reason);
            }
            const readyStart = Date.now();
            let source = groupSession(route, targetAnchors, target);
            let warmed;
            try {
                warmed = await withTimeout(source.ready, browserReadyTimeoutMs, 'browser_ready_timeout');
            } catch (readyErr) {
                const code = readyErr?.code || readyErr?.message;
                if (code === 'RISK_CONTROL' || code === 'NEED_LOGIN') {
                    const shot = source?.page
                        ? await captureBlockerScreenshot(source.page, 'last-blocker.png')
                        : null;
                    circuitBreaker.trip(code, shot);
                    closeSession();
                    throw readyErr;
                }
                closeSession();
                source = groupSession(route, targetAnchors, target);
                warmed = await withTimeout(source.ready, browserReadyTimeoutMs, 'browser_ready_timeout');
            }
            const { page, verifiedHeader, session } = warmed;
            readyMs = Date.now() - readyStart;
            const stampKey = targetStampKey(target);
            const sessionVerified = Boolean(session?.verifiedTargets?.has(stampKey));
            baseline = undefined;
            submitDiag = null;
            inFlightToken = null;
            let submissionStarted = false;
            const controller = new AbortController();
            const submitStart = Date.now();
            try {
                submittedAt = await withTimeout(submit(page, route, image ?? text, {
                    target,
                    anchors: targetAnchors,
                    verifiedHeader,
                    sessionVerified,
                    preferChatOnly: true,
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
                submitMs = Date.now() - submitStart;
                session?.verifiedTargets?.add(stampKey);
                touchIdleTimer();
                break;
            } catch (error) {
                controller.abort();
                const errCode = error?.code || error?.message;
                if (errCode === 'RISK_CONTROL' || errCode === 'NEED_LOGIN') {
                    const shot = await captureBlockerScreenshot(page, 'last-blocker.png');
                    circuitBreaker.trip(errCode, shot);
                    if (inFlightToken) {
                        selfTracker.releaseToken(inFlightToken);
                        inFlightToken = null;
                    }
                    closeSession();
                    throw error;
                }
                let canRetryUnclear = false;
                if (!image && attempt === 0 && error?.message === 'message_submit_not_cleared'
                    && error?.editorUnchanged === true && baseline) {
                    const checkStart = error.submittedAt ?? submitStart;
                    for (let check = 0; check < 3; check += 1) {
                        const probe = receipts.find(text, checkStart, baseline, target.thread);
                        if (probe.state === 'restricted') {
                            selfTracker.markBotSent(probe.id, inFlightToken);
                            const shot = await captureBlockerScreenshot(page, 'last-7523.png');
                            circuitBreaker.trip('7523_RESTRICTED', shot);
                            throw new Error('group_visibility_restricted');
                        }
                        if (probe.state === 'accepted') {
                            selfTracker.markBotSent(probe.id, inFlightToken);
                            touchIdleTimer();
                            return probe.id;
                        }
                        if (check < 2) await sleep(200);
                    }
                    canRetryUnclear = true;
                }
                if (image && attempt === 0 && error?.message === 'image_submit_not_cleared'
                    && error?.modalStillOpen === true && baseline && digest) {
                    const checkStart = error.submittedAt ?? submitStart;
                    for (let check = 0; check < 3; check += 1) {
                        const probe = receipts.findImage(digest, checkStart, baseline, target.thread);
                        if (probe.state === 'restricted') {
                            selfTracker.markBotSent(probe.id, inFlightToken);
                            inFlightToken = null;
                            const shot = await captureBlockerScreenshot(page, 'last-7523.png');
                            const cooldownMs = getImage7523CooldownMs();
                            const cd = imageIntervalGate.cooldown(cooldownMs);
                            console.warn('[douyin-web] Image 7523 restricted; pausing images only (plain text unaffected):', {
                                target: target.name,
                                cooldownMs: cd.gapMs,
                                resumeImagesAt: new Date(cd.nextAllowedAt).toISOString(),
                                screenshot: shot,
                            });
                            touchIdleTimer();
                            throw Object.assign(new Error('group_visibility_restricted'), { keepSession: true });
                        }
                        if (probe.state === 'accepted') {
                            selfTracker.markBotSent(probe.id, inFlightToken);
                            imageIntervalGate.record(Date.now());
                            touchIdleTimer();
                            return probe.id;
                        }
                        if (check < 2) await sleep(200);
                    }
                    canRetryUnclear = true;
                }
                if (inFlightToken) {
                    selfTracker.releaseToken(inFlightToken);
                    inFlightToken = null;
                }
                const canRetry = attempt === 0 && (
                    canRetryUnclear
                    || (!submissionStarted && (
                        retryablePreSubmit.has(error?.message)
                        || error?.message === 'browser_submit_timeout'
                        || error?.name === 'TimeoutError'
                    ))
                );
                closeSession();
                if (!canRetry) throw error;
                console.warn('[douyin-web] Retrying send on fresh page after error:', error?.message || error?.name);
            }
        }

        const receiptStart = Date.now();
        const receiptWaitMs = 12000;
        const deadline = Date.now() + receiptWaitMs;
        let pollAttempt = 0;
        do {
            const result = image
                ? receipts.findImage(digest, submittedAt, baseline, target.thread)
                : receipts.find(text, submittedAt, baseline, target.thread);
            if (result.state === 'restricted') {
                selfTracker.markBotSent(result.id, inFlightToken);
                inFlightToken = null;
                const shot = browserSession?.page
                    ? await captureBlockerScreenshot(browserSession.page, 'last-7523.png')
                    : null;
                if (image) {
                    const cooldownMs = getImage7523CooldownMs();
                    const cd = imageIntervalGate.cooldown(cooldownMs);
                    console.warn('[douyin-web] Image 7523 restricted; pausing images only (plain text unaffected):', {
                        target: target.name,
                        cooldownMs: cd.gapMs,
                        resumeImagesAt: new Date(cd.nextAllowedAt).toISOString(),
                        screenshot: shot,
                    });
                    touchIdleTimer();
                    throw Object.assign(new Error('group_visibility_restricted'), { keepSession: true });
                }
                circuitBreaker.trip('7523_RESTRICTED', shot);
                throw new Error('group_visibility_restricted');
            }
            if (result.state === 'accepted') {
                selfTracker.markBotSent(result.id, inFlightToken);
                const finishedAt = Date.now();
                lastSendFinishedAt = finishedAt;
                if (image) imageIntervalGate.record(finishedAt);
                touchIdleTimer();
                console.info('[douyin-web] Send timing:', {
                    kind: target.kind,
                    media: image ? 'image' : 'text',
                    reused: submitDiag?.reused ?? null,
                    fallback: submitDiag?.usedFallback ?? null,
                    attempt,
                    paceWaitMs,
                    readyMs,
                    submitMs,
                    receiptMs: Date.now() - receiptStart,
                    totalMs: Date.now() - sendStartedAt,
                });
                return result.id;
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            await sleep(Math.min(receiptPollDelay(pollAttempt), remaining));
            pollAttempt += 1;
        } while (Date.now() < deadline);
        selfTracker.releaseToken(inFlightToken);
        const timeoutShot = browserSession?.page
            ? await captureBlockerScreenshot(browserSession.page, 'last-receipt-timeout.png')
            : null;
        console.warn('[douyin-web] Delivery receipt timeout:', {
            kind: target.kind,
            ...(image ? { imageBytes: image.buffer.length } : { textLen: text.length }),
            waitedMs: Date.now() - submittedAt,
            attempt,
            screenshot: timeoutShot,
            ...(submitDiag ?? {}),
        });
        throw new Error('group_delivery_unknown');
    } catch (error) {
        if (inFlightToken) selfTracker.releaseToken(inFlightToken);
        if (!error?.keepSession) closeSession();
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
    if (circuitBreaker.isOpen()) {
        throw new Error('circuit_breaker_open:' + circuitBreaker.status().reason);
    }
    const route = requireRoute(settings);
    const target = findAllowedTarget(route, { sceneType: kind, thread: threadArg, peerUid: peerArg });
    if (!target) throw new Error('douyin_conversation_not_allowed');

    if (Array.isArray(message) && message.length === 1 && message[0]?.type === 'image') {
        const now = Date.now();
        const gate = imageIntervalGate.check(now);
        if (!gate.allowed) {
            console.info('[douyin-web] Skipping image during 1-2m interval cooldown:', {
                target: target.name,
                remainingMs: gate.remainingMs,
                nextAllowedAt: new Date(gate.nextAllowedAt).toISOString(),
            });
            return `douyin-image-throttled:${now}`;
        }
        const image = decodeOutgoingImage(message[0]);
        return enqueueSend(() => sendViaBrowser(route, target, null, image));
    }
    const text = applyOutgoingPrefix(classifyText(message), route.outgoingPrefix);
    return enqueueSend(() => sendViaBrowser(route, target, text));
}
