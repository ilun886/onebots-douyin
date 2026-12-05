import { strict as assert } from 'node:assert';
import { launchProfile, submitText } from '../src/browser.mjs';

const group = '群 [1]';
const marker = '用于辨认群聊的文字';
const accountName = '测试账号';
const publicId = 'fixture.123';
const title = '<span class="conversationConversationItemtitle">' + group + '</span>';
const groupHtml = '<div data-e2e="conversation-item" class="conversationConversationItemcurConversation">' +
    title + '</div><p>' + group + '(3)</p>' +
    '<div class="messageMessageListlist"><p>' + marker + '</p></div>' +
    '<div contenteditable="true" data-slate-editor="true" style="min-height:24px"></div>' +
    '<svg class="e2e-send-msg-btn" width="30" height="30" style="background:black"></svg>' +
    '<script>document.querySelector("svg").addEventListener("click",()=>{' +
    'window.sent=document.querySelector("[contenteditable]").innerText' +
    '});</script>';

const browser = await launchProfile();
try {
    await browser.route('https://www.douyin.com/**', async route => {
        const url = new URL(route.request().url());
        await route.fulfill({
            contentType: 'text/html; charset=utf-8',
            body: url.pathname === '/user/self'
                ? '<h1>' + accountName + '</h1><div>抖音号：' + publicId + '</div>'
                : groupHtml,
        });
    });
    const page = browser.pages()[0] ?? await browser.newPage();
    const route = { accountName, publicId, group, groupMarker: marker };
    await assert.rejects(submitText(page, { ...route, groupMarker: '另一个群的标记' }, '测试'), /group_binding/);
    assert.equal(await page.evaluate(() => window.sent), undefined);
    assert.equal(typeof await submitText(page, route, '离线测试'), 'number');
    assert.equal(await page.evaluate(() => window.sent), '离线测试');
    console.log('离线浏览器检查通过：核对账号、核对群聊并在模拟页面点击发送。');
} finally {
    await browser.close();
}
