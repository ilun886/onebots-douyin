import { join } from 'node:path';

const ADAPTER_VERSION = '1.0.1';
const ACCOUNT_FACTORY = '        const client = createClient({ dataDir: this.dataDir, autoLoad: false });';
const RECEIVE_MESSAGE = '    sdk.on("message", event => account.dispatchAwaited(projectDouyinMessage(event, projection())));';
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
    const importLine = 'import { allowIncoming, isolatedAccountDir, trySendGroupText } from ' + JSON.stringify(routeUrl) + ';\n';
    if (file === 'account.js' && source.split(ACCOUNT_FACTORY).length === 2
        && source.split(RECEIVE_MESSAGE).length === 2) {
        return importLine + source.replace(ACCOUNT_FACTORY, [
            '        const dataDir = isolatedAccountDir(this.dataDir, config.account_id, process.env.DOUYIN_ISOLATED_ACCOUNT);',
            '        const client = createClient({ dataDir, autoLoad: false });',
        ].join('\n')).replace(RECEIVE_MESSAGE, [
            '    sdk.on("message", async event => {',
            '        try {',
            '            if (await allowIncoming(String(accountId), String(event.threadId ?? ""), Boolean(event.isGroup))) {',
            '                await account.dispatchAwaited(projectDouyinMessage(event, projection()));',
            '            }',
            '        } catch (error) {',
            '            console.warn("[douyin-web] Incoming message handler failed:", error?.message || error);',
            '        }',
            '    });',
        ].join('\n'));
    }
    if (file === 'adapter.js' && source.split(SEND_MESSAGE).length === 2) {
        return importLine + source.replace(SEND_MESSAGE, SEND_MESSAGE + [
            '        const isGroup = params.scene_type === "group";',
            '        const thread = isGroup ? String(this.resolveId(params.scene_id).source) : null;',
            '        const id = await trySendGroupText(String(uin), thread, params.message);',
            '        if (id !== null) return { message_id: this.createId(id) };',
        ].join('\n') + '\n');
    }
    throw new Error('Unexpected Douyin adapter source for ' + file + '; inspect the upstream release before upgrading');
}
