import { join } from 'node:path';

const ADAPTER_VERSION = '1.0.1';
const ACCOUNT_FACTORY = '        const client = createClient({ dataDir: this.dataDir, autoLoad: false });';
const RECEIVE_MESSAGE = '    sdk.on("message", event => account.dispatchAwaited(projectDouyinMessage(event, projection())));';
const RECEIVE_NOTICE = [
    '    sdk.on("notice", event => {',
    '        const projected = projectDouyinNotice(event, projection());',
    '        return projected ? account.dispatchAwaited(projected) : undefined;',
    '    });',
].join('\n');
const SEND_MESSAGE = '    async sendMessage(uin, params) {\n';

export function isolatedAccountDir(sharedDir, account, isolatedAccount) {
    if (!isolatedAccount || account !== isolatedAccount) return sharedDir;
    if (!/^[A-Za-z0-9_-]+$/.test(isolatedAccount)) {
        throw new Error('DOUYIN_ISOLATED_ACCOUNT must contain only letters, digits, underscores or hyphens');
    }
    return join(sharedDir, 'isolated', isolatedAccount);
}

export function patchAdapter(file, source, version, routeUrl) {
    if (version !== ADAPTER_VERSION) {
        throw new Error('Unsupported @onebots/adapter-douyin version: ' + version);
    }
    const importLine = 'import { allowIncoming, allowIncomingNotice, isolatedAccountDir, prepareIncomingMessage, startGroupBrowser, trySendGroupMessage } from ' + JSON.stringify(routeUrl) + ';\n';
    if (file === 'account.js' && source.split(ACCOUNT_FACTORY).length === 2
        && source.split(RECEIVE_MESSAGE).length === 2
        && source.split(RECEIVE_NOTICE).length === 2) {
        return importLine + source.replace(ACCOUNT_FACTORY, [
            '        const dataDir = isolatedAccountDir(this.dataDir, config.account_id, process.env.DOUYIN_ISOLATED_ACCOUNT);',
            '        const client = createClient({ dataDir, autoLoad: false });',
        ].join('\n')).replace(RECEIVE_MESSAGE, [
            '    sdk.on("system.online", () => startGroupBrowser(String(accountId), {',
            '        dispatchMessage: event => account.dispatchAwaited(event),',
            '        getProjection: () => projection(),',
            '    }));',
            '    sdk.on("message", async event => {',
            '        try {',
            '            if (await allowIncoming(String(accountId), String(event.threadId ?? ""), Boolean(event.isGroup), String(event.senderUid ?? ""), String(event.text ?? ""), Boolean(event.isMentionMe))) {',
            '                const message = projectDouyinMessage(event, projection());',
            '                await account.dispatchAwaited(await prepareIncomingMessage(String(accountId), message));',
            '            }',
            '        } catch (error) {',
            '            console.warn("[douyin-web] Incoming message handler failed:", error?.message || error);',
            '        }',
            '    });',
        ].join('\n')).replace(RECEIVE_NOTICE, [
            '    sdk.on("notice", async event => {',
            '        try {',
            '            if (await allowIncomingNotice(String(accountId), event)) {',
            '                const projected = projectDouyinNotice(event, projection());',
            '                if (projected) await account.dispatchAwaited(projected);',
            '            }',
            '        } catch (error) {',
            '            console.warn("[douyin-web] Incoming notice handler failed:", error?.message || error);',
            '        }',
            '    });',
        ].join('\n'));
    }
    if (file === 'adapter.js' && source.split(SEND_MESSAGE).length === 2) {
        return importLine + source.replace(SEND_MESSAGE, SEND_MESSAGE + [
            '        const sceneType = params.scene_type;',
            '        const isGroup = sceneType === "group";',
            '        const isPrivate = sceneType === "private" || sceneType === "direct";',
            '        const sceneSource = (isGroup || isPrivate) ? String(this.resolveId(params.scene_id).source) : null;',
            '        const id = await trySendGroupMessage(String(uin), sceneSource, params.message,',
            '            isPrivate ? "private" : (isGroup ? "group" : String(sceneType ?? "")));',
            '        if (id !== null) return { message_id: this.createId(id) };',
        ].join('\n') + '\n');
    }
    throw new Error('Unexpected Douyin adapter source for ' + file + '; inspect the upstream release before upgrading');
}
