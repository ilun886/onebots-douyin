import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { basename, join } from 'node:path';

import { isolatedAccountDir, patchAdapter } from '../src/adapter-patch.mjs';
import { classifyReceipt, openReceipts } from '../src/receipt.mjs';
import { classifyText } from '../src/text.mjs';
import { permitsMessage } from '../src/route.mjs';

process.env.DOUYIN_ISOLATED_ACCOUNT = 'personal';

test('only the configured alias has a separate login directory', () => {
    assert.equal(isolatedAccountDir('shared', 'old', 'personal'), 'shared');
    assert.equal(basename(isolatedAccountDir('shared', 'personal', 'personal')), 'personal');
    assert.throws(() => isolatedAccountDir('shared', '../other', '../other'), /DOUYIN_ISOLATED_ACCOUNT/);
});

test('only the selected account participates in the enabled group', () => {
    const route = { enabled: true, account: 'personal', thread: 'group-a' };
    assert.equal(permitsMessage(route, 'personal', 'group-a'), true);
    assert.equal(permitsMessage(route, 'personal', 'group-b'), false);
    assert.equal(permitsMessage(route, 'personal', null), false);
    assert.equal(permitsMessage(route, 'old', 'group-a'), false);
    assert.equal(permitsMessage(route, 'old', 'group-b'), true);
    assert.equal(permitsMessage(null, 'personal', 'group-a'), false);
    assert.equal(permitsMessage(null, 'old', 'group-a'), true);
});

test('routing hooks reject unsupported adapters and unexpected source', () => {
    assert.throws(() => patchAdapter('adapter.js', '', '1.0.2', 'file:///route.mjs'), /Unsupported/);
    assert.throws(() => patchAdapter('adapter.js', '', '1.0.1', 'file:///route.mjs'), /Unexpected/);
    const patched = patchAdapter('adapter.js', '    async sendMessage(uin, params) {\n}', '1.0.1', 'file:///route.mjs');
    assert.match(patched, /await trySendGroupText/);
});

test('cloud sending accepts one short plain-text segment', () => {
    const text = value => ({ type: 'text', data: { text: value } });
    assert.equal(classifyText([text('你好')]), '你好');
    assert.equal(classifyText([text('  你好\u00A0 ')]), '你好');
    assert.throws(() => classifyText([text('第一行\n第二行')]));
    assert.throws(() => classifyText([text('你好\n')]));
    assert.throws(() => classifyText([text('x'.repeat(501))]));
    assert.throws(() => classifyText([text(''), { type: 'image' }]));
    assert.throws(() => classifyText('你好'));
});

test('a local message or a restricted receipt is never reported as delivered', () => {
    const message = { status: 0, msgId: '1234' };
    assert.deepEqual(classifyReceipt(message), { state: 'unknown' });
    assert.deepEqual(classifyReceipt({
        ...message, ext: { im_callback_status_code: '0', 's:visible': ['sender'] },
    }), { state: 'restricted' });
    assert.deepEqual(classifyReceipt({
        ...message, ext: { im_callback_status_code: '7523' },
    }), { state: 'restricted' });
    assert.deepEqual(classifyReceipt({
        ...message, ext: { im_callback_status_code: '0' },
    }), { state: 'accepted', id: '1234' });
});

test('a send only accepts a matching server receipt for the same group and sender', () => {
    const dir = mkdtempSync(join(tmpdir(), 'onebots-douyin-receipts-'));
    const receiptDb = join(dir, 'receipt.sqlite');
    try {
        const db = new DatabaseSync(receiptDb);
        try {
            db.exec('CREATE TABLE messages (conversation_id TEXT, create_time INTEGER, payload TEXT)');
            const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?)');
            const message = {
                msgType: 7, senderUid: '1', status: 0, version: 0, msgId: '123',
                content: JSON.stringify({ text: '测试' }),
                ext: { im_callback_status_code: '0' },
            };
            insert.run('ours', 1, JSON.stringify(message));
            insert.run('other', 3, JSON.stringify(message));
            insert.run('ours', 3, JSON.stringify({ ...message, senderUid: '2' }));
            insert.run('ours', 3, JSON.stringify({ ...message, ext: {} }));
            insert.run('ours', 4, JSON.stringify({
                ...message, ext: { im_callback_status_code: '7523' },
            }));
        } finally {
            db.close();
        }
        const receipts = openReceipts({ receiptDb, thread: 'ours', senderUid: '1' });
        try {
            assert.deepEqual(receipts.find('测试', 0), { state: 'accepted', id: '123' });
            assert.deepEqual(receipts.find('测试', 2), { state: 'restricted' });
            assert.deepEqual(receipts.find('测试', 5), { state: 'unknown' });
        } finally {
            receipts.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('receipt baseline handles clock skew, skips malformed rows and extracts recent anchors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'onebots-douyin-baseline-'));
    const receiptDb = join(dir, 'receipt.sqlite');
    try {
        const db = new DatabaseSync(receiptDb);
        try {
            db.exec('CREATE TABLE messages (conversation_id TEXT, create_time INTEGER, payload TEXT)');
            const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?)');
            const base = {
                msgType: 7, senderUid: '1', status: 0, version: 0,
                ext: { im_callback_status_code: '0' },
            };
            insert.run('ours', 99000, JSON.stringify({ ...base, msgId: '100', content: JSON.stringify({ text: '测试' }) }));
            insert.run('ours', 99100, '{invalid-json');
            insert.run('ours', 99200, JSON.stringify({ ...base, msgId: '101', content: 'not-json' }));
            insert.run('ours', 99300, JSON.stringify({ ...base, msgId: '102', content: JSON.stringify({ text: '最近群消息一' }) }));
            insert.run('ours', 99400, JSON.stringify({ ...base, msgId: '103', content: JSON.stringify({ text: '最近群消息二' }) }));

            const receipts = openReceipts({ receiptDb, thread: 'ours', senderUid: '1' });
            try {
                assert.deepEqual(receipts.recentAnchors(5), ['最近群消息二', '最近群消息一', '测试']);
                const baseline = receipts.snapshot();
                assert.deepEqual(receipts.find('测试', 100000, baseline), { state: 'unknown' });

                insert.run('ours', 97000, JSON.stringify({
                    ...base, msgId: '104', content: JSON.stringify({ text: '  测试\u00A0 ' }),
                }));
                assert.deepEqual(receipts.find('测试', 100000, baseline), { state: 'accepted', id: '104' });
            } finally {
                receipts.close();
            }
        } finally {
            db.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
