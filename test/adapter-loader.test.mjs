import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('the Node loader patches the installed adapter entrypoints without writing to them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'onebots-douyin-hook-'));
    try {
        const pkg = join(dir, 'node_modules', '@onebots', 'adapter-douyin');
        const lib = join(pkg, 'lib');
        mkdirSync(lib, { recursive: true });
        writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module', version: '1.0.1' }));
        writeFileSync(join(lib, 'adapter.js'), [
            'export class Adapter {',
            '    resolveId(id) { return { source: id }; }',
            '    createId(id) { return id; }',
            '    async sendMessage(uin, params) {',
            '        return "native";',
            '    }',
            '}',
        ].join('\n'));
        writeFileSync(join(lib, 'account.js'), [
            'const createClient = options => options;',
            'const projectDouyinMessage = event => event;',
            'const projectDouyinNotice = event => event;',
            'const projection = () => ({});',
            'export class Factory {',
            '    dataDir = "shared";',
            '    create(config) {',
            '        const client = createClient({ dataDir: this.dataDir, autoLoad: false });',
            '        return client;',
            '    }',
            '}',
            'export function wire(sdk, account, accountId) {',
            '    sdk.on("message", event => account.dispatchAwaited(projectDouyinMessage(event, projection())));',
            '    sdk.on("notice", event => {',
            '        const projected = projectDouyinNotice(event, projection());',
            '        return projected ? account.dispatchAwaited(projected) : undefined;',
            '    });',
            '}',
        ].join('\n'));
        const entry = join(dir, 'probe.mjs');
        writeFileSync(entry, [
            'import assert from "node:assert/strict";',
            'import { createCipheriv } from "node:crypto";',
            'import { EventEmitter } from "node:events";',
            'import { writeFileSync } from "node:fs";',
            'import { basename, join } from "node:path";',
            'import { setTimeout as sleep } from "node:timers/promises";',
            'import { Adapter } from "./node_modules/@onebots/adapter-douyin/lib/adapter.js";',
            'import { Factory, wire } from "./node_modules/@onebots/adapter-douyin/lib/account.js";',
            'assert.equal(await new Adapter().sendMessage("old", { scene_type: "private" }), "native");',
            'await assert.rejects(new Adapter().sendMessage("personal", { scene_type: "private" }), /not_allowed/);',
            'assert.equal(basename(new Factory().create({ account_id: "personal" }).dataDir), "personal");',
            'const sdk = new EventEmitter();',
            'const received = [];',
            'wire(sdk, { dispatchAwaited: async event => received.push(event) }, "personal");',
            'assert.equal(sdk.listenerCount("system.online"), 1);',
            'const routeFile = join(process.env.DOUYIN_DATA_ROOT, "douyin-web-route.json");',
            'writeFileSync(routeFile, JSON.stringify({ enabled: true, account: "personal", thread: "group-a",',
            '    accountName: "test", publicId: "test", senderUid: "1", group: "group-a", groupMarker: "marker" }));',
            'sdk.emit("message", { threadId: "group-a", isGroup: true });',
            'sdk.emit("message", { threadId: "group-b", isGroup: true });',
            'sdk.emit("notice", { type: "message.update", conversationType: 2, conversationId: "group-a" });',
            'sdk.emit("notice", { type: "group.member-increase", conversationType: 2, conversationId: "group-b" });',
            'await sleep(50);',
            'assert.deepEqual(received.map(e => e.threadId), ["group-a"]);',
            'const key = Buffer.alloc(32, 1);',
            'const iv = Buffer.alloc(12, 2);',
            'const webp = Buffer.from("RIFF0000WEBP");',
            'const adapter = new Adapter();',
            'const params = { scene_type: "group", scene_id: "group-a",',
            '    message: [{ type: "image", data: { file: "base64://bm90IGFuIGltYWdl" } }] };',
            'await assert.rejects(adapter.sendMessage("personal", { ...params, scene_id: "group-b" }), /not_allowed/);',
            'await assert.rejects(adapter.sendMessage("personal", params), /cloud_group_image_format_unsupported/);',
            'const cipher = createCipheriv("aes-256-gcm", key, iv);',
            'const signedUrl = "https://p11-sign.douyinpic.com/image";',
            'const encrypted = Buffer.concat([iv, cipher.update(webp), cipher.final(), cipher.getAuthTag()]);',
            'globalThis.fetch = async url => {',
            '    assert.equal(url.href, signedUrl);',
            '    return new Response(encrypted);',
            '};',
            'const imageSegment = { type: "image", data: { file: signedUrl, douyin: {',
            '    skey: key.toString("hex"), largeUrls: [signedUrl],',
            '} } };',
            'sdk.emit("message", { threadId: "group-a", isGroup: true, message: [imageSegment] });',
            'await sleep(50);',
            'const imageRef = "data:image/webp;base64," + webp.toString("base64");',
            'assert.deepEqual(received[1].message, [{ type: "image", data: { file: imageRef, url: imageRef } }]);',
            'writeFileSync(routeFile, "{broken-json");',
            'sdk.emit("message", { threadId: "group-a", isGroup: true });',
            'await sleep(50);',
            'assert.equal(received.length, 2);',
        ].join('\n'));
        const loader = new URL('../src/register.mjs', import.meta.url).href;
        execFileSync(process.execPath, ['--import', loader, entry], {
            env: { ...process.env, DOUYIN_DATA_ROOT: dir, DOUYIN_ISOLATED_ACCOUNT: 'personal' },
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
