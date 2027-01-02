import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { basename, join } from 'node:path';

import { isolatedAccountDir, patchAdapter } from '../src/adapter-patch.mjs';
import { decodeOutgoingImage } from '../src/image.mjs';
import { classifyReceipt, openReceipts } from '../src/receipt.mjs';
import { classifyText } from '../src/text.mjs';
import { applyOutgoingPrefix, allowIncomingNotice, buildSelfEchoEvent, computeSendPaceDelayMs, createCircuitBreaker, createImageIntervalGate, createSelfEchoTracker, formatDouyinShareMessage, matchesTriggerKeywords, permitsMessage, prepareIncomingMessage, receiptPollDelay, resolveUserAlias, withTimeout } from '../src/route.mjs';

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
    assert.match(patched, /await trySendGroupMessage/);
});

test('cloud sending accepts one short plain-text segment and normalizes inline newlines', () => {
    const text = value => ({ type: 'text', data: { text: value } });
    assert.equal(classifyText([text('你好')]), '你好');
    assert.equal(classifyText([text('  你好\u00A0 ')]), '你好');
    assert.equal(classifyText([text('第一行\n\n第二行')]), '第一行 第二行');
    assert.equal(classifyText([text('你好\n')]), '你好');
    assert.throws(() => classifyText([text('   \n  ')]));
    assert.throws(() => classifyText([text('x'.repeat(501))]));
    assert.throws(() => classifyText([text(''), { type: 'image' }]));
    assert.throws(() => classifyText('你好'));
});

test('outbound image validation accepts JPG and PNG and identifies GIF conversion inputs', () => {
    const image = buffer => ({ data: { file: `base64://${buffer.toString('base64')}` } });
    const jpg = Buffer.from([255, 216, 255]);
    assert.deepEqual(decodeOutgoingImage(image(jpg)), {
        name: 'onebots-image.jpg', mimeType: 'image/jpeg', buffer: jpg,
    });
    const png = Buffer.alloc(5_000_001);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
    assert.equal(decodeOutgoingImage(image(png.subarray(0, 5_000_000))).buffer.length, 5_000_000);
    assert.throws(() => decodeOutgoingImage(image(png)), /cloud_group_image_too_large/);
    assert.throws(() => decodeOutgoingImage(image(Buffer.from('RIFF0000WEBP'))),
        /cloud_group_image_format_unsupported/);
    const gif = Buffer.from(
        'R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBFAABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7',
        'base64',
    );
    const largeGif = Buffer.concat([gif, Buffer.alloc(5_000_001 - gif.length)]);
    const isolated = decodeOutgoingImage(image(largeGif));
    assert.equal(isolated.mimeType, 'image/gif');
    assert.ok(isolated.buffer.length < gif.length);
    assert.equal(isolated.buffer.at(-1), 0x3b);
    assert.throws(() => decodeOutgoingImage(image(gif.subarray(0, 20))), /cloud_group_gif_invalid/);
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

                const digest = '5d41402abc4b2a76b9719d911017c592';
                const image = { ...base, msgType: 27, content: JSON.stringify({ resource_url: { md5: digest } }) };
                insert.run('ours', 101000, JSON.stringify({ ...image, msgId: '105' }));
                insert.run('other', 102000, JSON.stringify({ ...image, msgId: '106' }));
                const imageBaseline = receipts.snapshot();
                assert.deepEqual(receipts.findImage(digest, 102000, imageBaseline), { state: 'unknown' });
                insert.run('ours', 102500, JSON.stringify({ ...image, msgId: '107',
                    ext: { im_callback_status_code: '7523' } }));
                assert.deepEqual(receipts.findImage(digest, 102000, imageBaseline), { state: 'restricted' });
                const restrictedBaseline = receipts.snapshot();
                insert.run('ours', 103000, JSON.stringify({ ...image, msgId: '108' }));
                assert.deepEqual(receipts.findImage(digest, 103000, restrictedBaseline), { state: 'accepted', id: '108' });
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

test('private whitelist only permits configured private peers and blocks others', () => {
    const route = {
        enabled: true,
        account: 'personal',
        thread: 'group-a',
        privatePeers: [
            { peerUid: '102', thread: '0:1:101:102', name: '测试好友' },
        ],
    };
    assert.equal(permitsMessage(route, 'personal', '0:1:101:102', 'private', '102'), true);
    assert.equal(permitsMessage(route, 'personal', null, 'private', '102'), true);
    assert.equal(permitsMessage(route, 'personal', '0:1:101:999999', 'private', '999999'), false);
    assert.equal(permitsMessage(route, 'personal', null, 'private', '999999'), false);
    assert.equal(permitsMessage(route, 'old', null, 'private', '102'), false);
    assert.equal(permitsMessage(route, 'old', null, 'private', '999999'), true);
});

test('self-echo tracker prevents loops on bot-sent and in-flight messages and builds valid events', () => {
    const tracker = createSelfEchoTracker();
    const token = tracker.markInFlight('group-a', '你好呀', 1000);
    // In-flight bot message arrives before receipt returns: must be suppressed and consume the token.
    assert.equal(tracker.acceptSelfMessage('group-a', '9001', '你好呀', '', 1200), null);
    // Same msgId again is still suppressed.
    assert.equal(tracker.acceptSelfMessage('group-a', '9001', '你好呀', '', 1300), null);
    // User manually types the same text afterwards with a new msgId: must be accepted!
    assert.equal(tracker.acceptSelfMessage('group-a', '9002', '你好呀', '', 1400), '你好呀');
    // Explicitly recorded bot msgId is never echoed.
    tracker.markBotSent('9003', token);
    assert.equal(tracker.acceptSelfMessage('group-a', '9003', '机器人回复', '', 1500), null);
    // Optional prefix filtering works when configured.
    assert.equal(tracker.acceptSelfMessage('group-a', '9004', '普通话', '.', 1600), null);
    assert.equal(tracker.acceptSelfMessage('group-a', '9005', '. 问个事', '.', 1700), '问个事');

    const proj = { botId: 'bot-1', createId: value => `id:${value}` };
    const groupEvent = buildSelfEchoEvent(
        { kind: 'group', thread: '1001', name: '测试群' },
        { id: '9002', text: '你好呀', createTime: 1400 },
        { senderUid: '102', senderName: '测试账号（本人）' },
        proj,
    );
    assert.equal(groupEvent.message_type, 'group');
    assert.equal(groupEvent.scene_id, 'id:1001');
    assert.equal(groupEvent.sender.id, 'id:102');

    const privateEvent = buildSelfEchoEvent(
        { kind: 'private', thread: '0:1:self:102', peerUid: '102', name: '测试好友' },
        { id: '9006', text: '私聊一句', createTime: 1800 },
        { senderUid: '102', senderName: '测试账号（本人）' },
        proj,
    );
    assert.equal(privateEvent.message_type, 'private');
    assert.equal(privateEvent.scene_id, 'id:102');
    assert.equal(privateEvent.sender.id, 'id:102');
});

test('trigger keyword matcher handles @测试机器人, @备用称呼, full-width ＠ and native mentions', () => {
    const keywords = ['@测试机器人', '@备用称呼'];
    assert.equal(matchesTriggerKeywords('普通聊天不触发', keywords, false), false);
    assert.equal(matchesTriggerKeywords('@测试机器人 在吗', keywords, false), true);
    assert.equal(matchesTriggerKeywords('你好 @备用称呼 帮我看看', keywords, false), true);
    assert.equal(matchesTriggerKeywords('＠测试机器人 晚上好', keywords, false), true);
    assert.equal(matchesTriggerKeywords('＠备用称呼', keywords, false), true);
    assert.equal(matchesTriggerKeywords('无关键字但是原生艾特', keywords, true), true);
    assert.equal(matchesTriggerKeywords('任意消息', [], false), true);
});

test('applyOutgoingPrefix prepends configured AI tag without duplicating it', () => {
    assert.equal(applyOutgoingPrefix('你好呀', '（助手）'), '（助手）你好呀');
    assert.equal(applyOutgoingPrefix('（助手）你好呀', '（助手）'), '（助手）你好呀');
    assert.equal(applyOutgoingPrefix('你好呀', ''), '你好呀');
    assert.equal(applyOutgoingPrefix('你好呀', '  （助手）\n '), '（助手）你好呀');
});

test('withTimeout resolves fast promises and rejects hung promises with label', async () => {
    assert.equal(await withTimeout(Promise.resolve('ok'), 200, 'never'), 'ok');
    await assert.rejects(
        () => withTimeout(new Promise(() => {}), 30, 'browser_submit_timeout'),
        /browser_submit_timeout/,
    );
});

test('recentAnchors prefers plain text over emoji messages and falls back when needed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'onebots-douyin-anchors-'));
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
            insert.run('ours', 1000, JSON.stringify({ ...base, msgId: '1', content: JSON.stringify({ text: '纯文本锚点一' }) }));
            insert.run('ours', 2000, JSON.stringify({ ...base, msgId: '2', content: JSON.stringify({ text: '带表情消息🐟' }) }));
            insert.run('ours', 3000, JSON.stringify({ ...base, msgId: '3', content: JSON.stringify({ text: '纯文本锚点二' }) }));
            insert.run('ours', 4000, JSON.stringify({ ...base, msgId: '4', content: JSON.stringify({ text: '最新带表情😤' }) }));
        } finally {
            db.close();
        }
        const receipts = openReceipts({ receiptDb, thread: 'ours', senderUid: '1' });
        try {
            assert.deepEqual(
                receipts.recentAnchors(3),
                ['纯文本锚点二', '纯文本锚点一', '最新带表情😤'],
            );
            assert.deepEqual(
                receipts.recentAnchors(2),
                ['纯文本锚点二', '纯文本锚点一'],
            );
        } finally {
            receipts.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('receiptPollDelay ramps up from fast short polling to capped interval', () => {
    assert.deepEqual(
        [0, 1, 2, 3, 4, 5, 6, 10].map(receiptPollDelay),
        [50, 80, 120, 180, 250, 400, 400, 400],
    );
});

test('circuit breaker trips on risk control / need login and stays open until reset', () => {
    const breaker = createCircuitBreaker();
    assert.equal(breaker.isOpen(), false);
    breaker.trip('RISK_CONTROL', '/data/douyin-web/last-blocker.png');
    assert.equal(breaker.isOpen(), true);
    assert.equal(breaker.status().reason, 'RISK_CONTROL');
    assert.equal(breaker.status().screenshot, '/data/douyin-web/last-blocker.png');
    breaker.reset();
    assert.equal(breaker.isOpen(), false);
    assert.equal(breaker.status().reason, null);
});

test('allowIncomingNotice blocks message.update echoes and non-whitelisted notices', async () => {
    assert.equal(await allowIncomingNotice('personal', { type: 'message.update', conversationType: 2, conversationId: 'group-a' }), false);
    assert.equal(await allowIncomingNotice('old', { type: 'message.update', conversationType: 2, conversationId: 'group-a' }), false);
    assert.equal(await allowIncomingNotice('old', { type: 'group.member-increase', conversationType: 2, conversationId: 'group-b' }), true);
});

test('prepareIncomingMessage normalizes reply segments and degrades unresolvable emoji images', async () => {
    const replyEvent = {
        raw_event: {
            referenceInfo: {
                refMessageId: '7724953266019534336',
                hint: JSON.stringify({ content: '朋友好玩', nickname: '不会拍的air' }),
            },
        },
        message: [
            { type: 'reply', data: { message_id: { number: 123456789, string: '7724953266019534336' } } },
            { type: 'text', data: { text: '真的吗' } },
        ],
    };
    const out = await prepareIncomingMessage('personal', replyEvent);
    assert.deepEqual(out.message, [
        { type: 'reply', data: { id: '123456789', sender_nickname: '不会拍的air', message_str: '朋友好玩', text: '朋友好玩' } },
        { type: 'text', data: { text: '真的吗' } },
    ]);

    const brokenReplyEvent = {
        raw_event: {
            referenceInfo: { hint: JSON.stringify({ content: '原话', nickname: '测试' }) },
        },
        message: [
            { type: 'reply', data: { message_id: 'not-a-number' } },
            { type: 'text', data: { text: '回复' } },
        ],
    };
    const outBroken = await prepareIncomingMessage('personal', brokenReplyEvent);
    assert.deepEqual(outBroken.message, [
        { type: 'text', data: { text: '[引用 测试: 原话] ' } },
        { type: 'text', data: { text: '回复' } },
    ]);

    const bareEmojiEvent = {
        raw_event: { rawContent: JSON.stringify({ url: { uri: 'ies.fe.effect/abc123' } }) },
        message: [{ type: 'image', data: { file: 'ies.fe.effect/abc123', emoji: true } }],
    };
    const outEmoji = await prepareIncomingMessage('personal', bareEmojiEvent);
    assert.deepEqual(outEmoji.message, [{ type: 'text', data: { text: '[表情]' } }]);

    const origFetch = globalThis.fetch;
    try {
        const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]);
        const stickerUrl = 'https://p26-sign.douyinpic.com/obj/tos-cn-o-0812/test-sticker';
        globalThis.fetch = async url => {
            assert.equal(url.href, stickerUrl);
            return new Response(png);
        };
        const stickerEvent = {
            raw_event: {
                rawContent: JSON.stringify({
                    url: { uri: 'tos-cn-o-0812/test-sticker', url_list: [stickerUrl] },
                }),
            },
            message: [{ type: 'image', data: { file: 'tos-cn-o-0812/test-sticker', emoji: true } }],
        };
        const outSticker = await prepareIncomingMessage('personal', stickerEvent);
        const expected = `data:image/png;base64,${png.toString('base64')}`;
        assert.deepEqual(outSticker.message, [{ type: 'image', data: { file: expected, url: expected } }]);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('7523 circuit breaker cools down for fixed 2 minutes without escalation while risk control stays permanent', () => {
    let clock = 1_000_000;
    const breaker = createCircuitBreaker({
        now: () => clock,
        restrictedCooldownMs: () => 120_000,
    });
    breaker.trip('7523_RESTRICTED', '/data/douyin-web/last-7523.png');
    assert.equal(breaker.isOpen(), true);
    assert.equal(breaker.status().remainingMs, 120_000);

    clock += 119_999;
    assert.equal(breaker.isOpen(), true);

    clock += 1;
    assert.equal(breaker.isOpen(), false);
    assert.equal(breaker.status().reason, null);

    // Second 7523 stays fixed at 120_000ms (no backoff escalation).
    breaker.trip('7523_RESTRICTED');
    assert.equal(breaker.status().remainingMs, 120_000);
    clock += 120_000;
    assert.equal(breaker.isOpen(), false);

    // RISK_CONTROL remains permanent until manual reset.
    breaker.trip('RISK_CONTROL', '/data/douyin-web/last-blocker.png');
    clock += 60 * 60 * 1000;
    assert.equal(breaker.isOpen(), true);
    assert.equal(breaker.status().cooldownUntil, null);
    breaker.reset();
    assert.equal(breaker.isOpen(), false);
});

test('computeSendPaceDelayMs adds random 1.5~2.5s buffer only for images or back-to-back sends', () => {
    assert.equal(computeSendPaceDelayMs({ isImage: false, lastSendFinishedAt: 0, now: 10_000 }), 0);
    assert.equal(computeSendPaceDelayMs({ isImage: true, lastSendFinishedAt: 0, now: 10_000 }), 0);
    // Normal text with >= 2.5s natural gap -> 0ms extra wait.
    assert.equal(computeSendPaceDelayMs({ isImage: false, lastSendFinishedAt: 10_000, now: 13_000, random: () => 0.5 }), 0);
    // Back-to-back text (elapsed 200ms) -> 1500~2500 - 200 = 1300~2300ms.
    assert.equal(computeSendPaceDelayMs({ isImage: false, lastSendFinishedAt: 10_000, now: 10_200, random: () => 0 }), 1300);
    assert.equal(computeSendPaceDelayMs({ isImage: false, lastSendFinishedAt: 10_000, now: 10_200, random: () => 0.9999 }), 2300);
    // Image sent immediately after text (elapsed 0ms) -> 1500~2500ms.
    assert.equal(computeSendPaceDelayMs({ isImage: true, lastSendFinishedAt: 10_000, now: 10_000, random: () => 0 }), 1500);
    assert.equal(computeSendPaceDelayMs({ isImage: true, lastSendFinishedAt: 10_000, now: 10_000, random: () => 0.5 }), 2000);
    assert.equal(computeSendPaceDelayMs({ isImage: true, lastSendFinishedAt: 10_000, now: 10_000, random: () => 0.9999 }), 2500);
    // Image sent after >= 2.5s gap -> 0ms extra wait.
    assert.equal(computeSendPaceDelayMs({ isImage: true, lastSendFinishedAt: 10_000, now: 12_600, random: () => 0.9999 }), 0);
});

test('createImageIntervalGate enforces random 1~2 minute cooldown between Douyin image sends', () => {
    let clock = 500_000;
    let randVal = 0;
    const gate = createImageIntervalGate({
        now: () => clock,
        random: () => randVal,
        rangeMs: () => ({ minMs: 60_000, maxMs: 120_000 }),
    });
    assert.equal(gate.check().allowed, true);

    // First image records minimum 60s when random=0.
    const first = gate.record();
    assert.equal(first.gapMs, 60_000);
    assert.equal(gate.check().allowed, false);
    assert.equal(gate.check().remainingMs, 60_000);

    clock += 59_999;
    assert.equal(gate.check().allowed, false);
    clock += 1;
    assert.equal(gate.check().allowed, true);

    // Second image records maximum 120s when random~1, and baseTime supports post-7523 offset.
    randVal = 0.99999;
    const second = gate.record(clock + 120_000);
    assert.equal(second.gapMs, 120_000);
    assert.equal(gate.check().remainingMs, 240_000);

    clock += 240_000;
    assert.equal(gate.check().allowed, true);
});

test('prepareIncomingMessage maps numeric sender names and @ mention targets via userAliases', async () => {
    const aliases = {
        '2577669953961165': '秋雨',
        '11727910728': '昊',
        '17366939989': '昊',
        '3207689626457675': '鱼',
    };
    assert.equal(resolveUserAlias(aliases, { source: '11727910728', number: 17366939989 }), '昊');
    assert.equal(resolveUserAlias(aliases, '999999999'), '');

    const event = {
        raw_event: { senderUid: '2577669953961165' },
        sender: { id: { source: '2577669953961165', number: 22185973363 }, name: '2577669953961165' },
        message: [
            { type: 'at', data: { qq: { source: '11727910728', number: 17366939989 } } },
            { type: 'text', data: { text: ' 累了' } },
        ],
    };
    const out = await prepareIncomingMessage('personal', event, { aliases });
    assert.equal(out.sender.name, '秋雨');
    assert.equal(out.message[0].data.name, '昊');
    assert.deepEqual(out.message[0].data.qq, { source: '11727910728', number: 17366939989 });

    // Unknown sender stays untouched without throwing.
    const unknownEvent = {
        raw_event: { senderUid: '888888888' },
        sender: { id: { source: '888888888', number: 12345 }, name: '888888888' },
        message: [{ type: 'text', data: { text: '你好' } }],
    };
    const outUnknown = await prepareIncomingMessage('personal', unknownEvent, { aliases });
    assert.equal(outUnknown.sender.name, '888888888');
});

test('formatDouyinShareMessage and prepareIncomingMessage label shared videos and comments cleanly', async () => {
    const videoRaw = {
        msgType: 8,
        rawContent: JSON.stringify({
            aweType: 800,
            awemeType: 0,
            content_name: '用户61983349538',
            content_title: '这个就是我呀，太肥了然后被卡住了。#兔子',
        }),
    };
    assert.equal(
        formatDouyinShareMessage(videoRaw),
        '[分享抖音视频(作者: 用户61983349538): 这个就是我呀，太肥了然后被卡住了。#兔子]',
    );

    const photoRaw = {
        msgType: 77,
        rawContent: JSON.stringify({
            aweType: 0,
            awemeType: 68,
            content_name: '梓川雪',
            content_title: '给我个游戏搭子吧#q版流萤',
        }),
    };
    assert.equal(
        formatDouyinShareMessage(photoRaw),
        '[分享抖音图文/视频(作者: 梓川雪): 给我个游戏搭子吧#q版流萤]',
    );

    const commentRaw = {
        msgType: 105,
        senderUid: '2577669953961165',
        rawContent: JSON.stringify({
            aweType: 10500,
            aweme_title: '这就是恋爱的感觉嘛',
            comment_user_name: '禾呈.',
            comment: '',
            comment_id: '7725747731721880377',
        }),
    };
    const outComment = await prepareIncomingMessage(
        'personal',
        {
            raw_event: commentRaw,
            sender: { id: { source: '2577669953961165', number: 22185973363 }, name: '2577669953961165' },
            message: [{ type: 'text', data: { text: commentRaw.rawContent } }],
        },
        { aliases: { '2577669953961165': '秋雨' } },
    );
    assert.equal(outComment.sender.name, '秋雨');
    assert.deepEqual(outComment.message, [
        { type: 'text', data: { text: '[分享抖音评论(视频: 这就是恋爱的感觉嘛, 评论者: 禾呈.): [图片/表情评论]]' } },
    ]);
});

test('imageIntervalGate supports dedicated 10m cooldown after image 7523 without affecting text', () => {
    let clock = 1_000_000;
    const gate = createImageIntervalGate({ now: () => clock });
    const cd = gate.cooldown(600_000);
    assert.equal(cd.gapMs, 600_000);
    assert.equal(gate.check().allowed, false);
    assert.equal(gate.check().remainingMs, 600_000);
    clock += 599_999;
    assert.equal(gate.check().allowed, false);
    clock += 1;
    assert.equal(gate.check().allowed, true);
});
