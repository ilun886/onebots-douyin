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
            '    async sendMessage(uin, params) {',
            '        return "native";',
            '    }',
            '}',
        ].join('\n'));
        writeFileSync(join(lib, 'account.js'), [
            'const createClient = options => options;',
            'const projectDouyinMessage = event => event;',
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
            '}',
        ].join('\n'));
        const entry = join(dir, 'probe.mjs');
        writeFileSync(entry, [
            'import assert from "node:assert/strict";',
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
            'const routeFile = join(process.env.DOUYIN_DATA_ROOT, "douyin-web-route.json");',
            'writeFileSync(routeFile, JSON.stringify({ enabled: true, account: "personal", thread: "group-a" }));',
            'sdk.emit("message", { threadId: "group-a", isGroup: true });',
            'sdk.emit("message", { threadId: "group-b", isGroup: true });',
            'await sleep(50);',
            'assert.deepEqual(received.map(e => e.threadId), ["group-a"]);',
            'writeFileSync(routeFile, "{broken-json");',
            'sdk.emit("message", { threadId: "group-a", isGroup: true });',
            'await sleep(50);',
            'assert.equal(received.length, 1);',
        ].join('\n'));
        const loader = new URL('../src/register.mjs', import.meta.url).href;
        execFileSync(process.execPath, ['--import', loader, entry], {
            env: { ...process.env, DOUYIN_DATA_ROOT: dir, DOUYIN_ISOLATED_ACCOUNT: 'personal' },
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
