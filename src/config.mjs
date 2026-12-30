import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const dataRoot = process.env.DOUYIN_DATA_ROOT || '/data';
export const browserState = join(dataRoot, 'douyin-web');
export const isolatedAlias = () => process.env.DOUYIN_ISOLATED_ACCOUNT || '';

export async function readRoute() {
    try {
        return JSON.parse((await readFile(join(dataRoot, 'douyin-web-route.json'), 'utf8')).replace(/^\uFEFF/, ''));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

export function assertBrowserAccount(route) {
    if (!route?.accountName?.trim() || typeof route.publicId !== 'string'
        || !/^[A-Za-z0-9._-]{1,64}$/.test(route.publicId)) {
        throw new Error('Set accountName and publicId in douyin-web-route.json');
    }
}

export function normalizeTriggerKeywords(rawKeywords) {
    if (!Array.isArray(rawKeywords)) return [];
    const seen = new Set();
    const keywords = [];
    for (const item of rawKeywords) {
        if (typeof item !== 'string') continue;
        const normalized = item.replace(/＠/g, '@').trim();
        if (!normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        keywords.push(normalized);
    }
    return keywords;
}

function normalizePrivatePeers(rawPeers) {
    if (!Array.isArray(rawPeers)) return [];
    const peers = [];
    for (const item of rawPeers) {
        if (!item || typeof item !== 'object') continue;
        const peerUid = typeof item.peerUid === 'string' ? item.peerUid.trim() : '';
        const thread = typeof item.thread === 'string' ? item.thread.trim() : '';
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        const marker = typeof item.marker === 'string' ? item.marker.trim() : '';
        const requireTrigger = item.requireTrigger !== false;
        if (!/^\d+$/.test(peerUid) || !thread || !name) continue;
        peers.push({ peerUid, thread, name, marker, requireTrigger });
    }
    return peers;
}

export function normalizeUserAliases(rawAliases, rawPeers = []) {
    const aliases = {};
    for (const peer of normalizePrivatePeers(rawPeers)) {
        aliases[peer.peerUid] = peer.name;
    }
    if (rawAliases && typeof rawAliases === 'object' && !Array.isArray(rawAliases)) {
        for (const [rawKey, rawVal] of Object.entries(rawAliases)) {
            const key = String(rawKey ?? '').trim();
            const val = typeof rawVal === 'string' ? rawVal.replace(/[\r\n]/g, '').trim() : '';
            if (key && val) aliases[key] = val;
        }
    }
    return aliases;
}

function normalizeSelfEcho(raw) {
    if (!raw || typeof raw !== 'object' || raw.enabled !== true) {
        return { enabled: false, senderUid: '', senderName: '', prefix: '' };
    }
    const senderUid = typeof raw.senderUid === 'string' && /^\d+$/.test(raw.senderUid.trim())
        ? raw.senderUid.trim() : '';
    const senderName = typeof raw.senderName === 'string' && raw.senderName.trim()
        ? raw.senderName.trim() : '本人';
    const prefix = typeof raw.prefix === 'string' ? raw.prefix : '';
    return { enabled: true, senderUid, senderName, prefix };
}

export function listAllowedTargets(settings) {
    if (!settings || settings.enabled !== true) return [];
    const targets = [];
    if (typeof settings.thread === 'string' && settings.thread.trim()) {
        targets.push({
            kind: 'group',
            thread: settings.thread.trim(),
            name: typeof settings.group === 'string' ? settings.group.trim() : '',
            marker: typeof settings.groupMarker === 'string' ? settings.groupMarker.trim() : '',
        });
    }
    for (const peer of normalizePrivatePeers(settings.privatePeers)) {
        targets.push({
            kind: 'private',
            thread: peer.thread,
            peerUid: peer.peerUid,
            name: peer.name,
            marker: peer.marker,
            requireTrigger: peer.requireTrigger,
        });
    }
    return targets;
}

export function requireRoute(route) {
    assertBrowserAccount(route);
    if (!/^[A-Za-z0-9_-]+$/.test(isolatedAlias()) || route.account !== isolatedAlias()
        || typeof route.senderUid !== 'string' || !/^\d+$/.test(route.senderUid)
        || !route.group?.trim() || !route.groupMarker?.trim()
        || typeof route.thread !== 'string' || !route.thread.trim()) {
        throw new Error('Set the isolated account, sender UID, group name, thread ID and group marker');
    }
    const privatePeers = normalizePrivatePeers(route.privatePeers);
    const userAliases = normalizeUserAliases(route.userAliases, privatePeers);
    const selfEcho = normalizeSelfEcho(route.selfEcho);
    const triggerKeywords = normalizeTriggerKeywords(route.triggerKeywords);
    const outgoingPrefix = typeof route.outgoingPrefix === 'string'
        ? route.outgoingPrefix.replace(/[\r\n]/g, '').trim() : '';
    return {
        ...route,
        privatePeers,
        userAliases,
        selfEcho,
        triggerKeywords,
        outgoingPrefix,
        targets: listAllowedTargets({ ...route, privatePeers }),
        receiptDb: join(dataRoot, 'data', 'douyin', 'isolated', route.account,
            'accounts', route.senderUid, 'im-state.sqlite'),
    };
}
