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

export function requireRoute(route) {
    assertBrowserAccount(route);
    if (!/^[A-Za-z0-9_-]+$/.test(isolatedAlias()) || route.account !== isolatedAlias()
        || typeof route.senderUid !== 'string' || !/^\d+$/.test(route.senderUid)
        || !route.group?.trim() || !route.groupMarker?.trim()
        || typeof route.thread !== 'string' || !route.thread.trim()) {
        throw new Error('Set the isolated account, sender UID, group name, thread ID and group marker');
    }
    return {
        ...route,
        receiptDb: join(dataRoot, 'data', 'douyin', 'isolated', route.account,
            'accounts', route.senderUid, 'im-state.sqlite'),
    };
}
