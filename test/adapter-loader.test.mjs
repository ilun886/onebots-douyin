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
            'export class Factory {',
            '    dataDir = "shared";',
            '    create(config) {',
            '        const client = createClient({ dataDir: this.dataDir, autoLoad: false });',
            '        return client;',
            '    }',
            '}',
            'export function wire(sdk, account) {',
            '    sdk.on("message", event => account.dispatchAwaited(projectDouyinMessage(event, projection())));',
            '}',
        ].join('\n'));
        const entry = join(dir, 'probe.mjs');
        writeFileSync(entry, [
            'import assert from "node:assert/strict";',
            'import { basename } from "node:path";',
            'import { Adapter } from "./node_modules/@onebots/adapter-douyin/lib/adapter.js";',
            'import { Factory } from "./node_modules/@onebots/adapter-douyin/lib/account.js";',
            'assert.equal(await new Adapter().sendMessage("old", { scene_type: "private" }), "native");',
            'await assert.rejects(new Adapter().sendMessage("personal", { scene_type: "private" }), /not_allowed/);',
            'assert.equal(basename(new Factory().create({ account_id: "personal" }).dataDir), "personal");',
        ].join('\n'));
        const loader = new URL('../src/register.mjs', import.meta.url).href;
        execFileSync(process.execPath, ['--import', loader, entry], {
            env: { ...process.env, DOUYIN_DATA_ROOT: dir, DOUYIN_ISOLATED_ACCOUNT: 'personal' },
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
