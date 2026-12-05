import { strict as assert } from 'node:assert';
import { launchProfile, submitText } from '../src/browser.mjs';

const group = '群 [1]';
const marker = '用于辨认群聊的文字';
const accountName = '测试账号';
const publicId = 'fixture.123';
const title = '<span class="conversationConversationItemtitle">' + group + '</span>';
const selfHtml = '<div id="app"></div><script>setTimeout(()=>{' +
    'document.getElementById("app").innerHTML=' +
    JSON.stringify('<h1>' + accountName + '</h1><div>抖音号：' + publicId + '</div>') +
    ';},150);</script>';
const groupHtml = '<div data-e2e="conversation-item" class="conversationConversationItemcurConversation">' +
    title + '</div><p>' + group + '(3)</p>' +
    '<div class="messageMessageListlist"></div>' +
    '<div contenteditable="true" data-slate-editor="true" style="min-height:24px"></div>' +
    '<svg class="e2e-send-msg-btn" width="30" height="30" style="background:black"></svg>' +
    '<script>setTimeout(()=>{' +
    'document.querySelector(".messageMessageListlist").innerHTML=' +
    JSON.stringify('<p>' + group + '(3)</p><p>' + marker + '</p><p>最近群消息一</p><p>最近群消息二</p>') +
    ';},150);' +
    'document.querySelector("svg").addEventListener("click",()=>{' +
    'window.sent=document.querySelector("[contenteditable]").innerText' +
    '});</script>';

const browser = await launchProfile();
try {
    await browser.route('https://www.douyin.com/**', async route => {
        const url = new URL(route.request().url());
        await route.fulfill({
            contentType: 'text/html; charset=utf-8',
            body: url.pathname === '/user/self' ? selfHtml : groupHtml,
        });
    });
    const page = browser.pages()[0] ?? await browser.newPage();
    const route = { accountName, publicId, group, groupMarker: marker };
    await assert.rejects(submitText(page, { ...route, groupMarker: '另一个群的标记' }, '测试'), /group_binding/);
    assert.equal(await page.evaluate(() => window.sent), undefined);

    let beforeClickCalled = false;
    assert.equal(typeof await submitText(page, route, '离线测试', {
        beforeClick: () => {
            beforeClickCalled = true;
        },
    }), 'number');
    assert.equal(beforeClickCalled, true);
    assert.equal(await page.evaluate(() => window.sent), '离线测试');

    assert.equal(typeof await submitText(
        page,
        { ...route, groupMarker: '已滑出窗口的旧标记' },
        '动态锚点测试',
        { anchors: ['最近群消息一', '最近群消息二'] },
    ), 'number');
    assert.equal(await page.evaluate(() => window.sent), '动态锚点测试');
    console.log('离线浏览器检查通过：核对延迟账号、抗标题干扰、动态锚点并在模拟页面点击发送。');
} finally {
    await browser.close();
}
