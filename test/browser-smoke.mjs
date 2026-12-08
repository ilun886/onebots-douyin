import { strict as assert } from 'node:assert';
import { launchProfile, submitImage, submitText, verifyGroup } from '../src/browser.mjs';

const group = '群 [1]';
const peerName = '私聊好友A';
const marker = '用于辨认群聊的文字';
const accountName = '测试账号';
const publicId = 'fixture.123';
const title = '<span class="conversationConversationItemtitle">' + group + '</span>';
const peerTitle = '<span class="conversationConversationItemtitle">' + peerName + '</span>';
const selfHtml = '<div id="app"></div><script>setTimeout(()=>{' +
    'document.getElementById("app").innerHTML=' +
    JSON.stringify('<h1>' + accountName + '</h1><div>抖音号：' + publicId + '</div>') +
    ';},150);</script>';
const groupHtml = '<div id="row-group" data-e2e="conversation-item" class="conversationConversationItemcurConversation">' +
    title + '</div>' +
    '<div id="row-peer" data-e2e="conversation-item">' + peerTitle + '</div>' +
    '<p id="chat-header">' + group + '(3)</p>' +
    '<div class="messageMessageListlist"></div>' +
    '<style>@keyframes shiftEditor { to { transform: translateX(200px) } }</style>' +
    '<div contenteditable="true" data-slate-editor="true" ' +
    'style="min-height:24px; animation:shiftEditor 1s linear infinite alternate"></div>' +
    '<div class="componentsRightPanelinputArea"><div class="MsgInputFileUploadim-saas-fileUploader">' +
    '<input type="file" class="semi-upload-hidden-input" hidden></div></div>' +
    '<div class="semi-modal-content" hidden><button class="MsgInputSendFileModalbtnSure">发送（1）</button></div>' +
    '<svg class="e2e-send-msg-btn" width="30" height="30" style="background:black"></svg>' +
    '<script>setTimeout(()=>{' +
    'document.querySelector(".messageMessageListlist").innerHTML=' +
    JSON.stringify('<p>' + group + '(3)</p><p>' + marker + '</p><p>最近群消息一</p><p>最近群消息二</p>') +
    ';},150);' +
    'document.getElementById("row-peer").addEventListener("click",()=>{' +
    'document.getElementById("row-group").classList.remove("conversationConversationItemcurConversation");' +
    'document.getElementById("row-peer").classList.add("conversationConversationItemcurConversation");' +
    'document.getElementById("chat-header").textContent=' + JSON.stringify(peerName) + ';' +
    'document.querySelector(".messageMessageListlist").innerHTML="<p>私聊最近一句</p>";' +
    '});' +
    'document.getElementById("row-group").addEventListener("click",()=>{' +
    'document.getElementById("row-peer").classList.remove("conversationConversationItemcurConversation");' +
    'document.getElementById("row-group").classList.add("conversationConversationItemcurConversation");' +
    'document.getElementById("chat-header").textContent=' + JSON.stringify(group + '(3)') + ';' +
    'document.querySelector(".messageMessageListlist").innerHTML=' +
    JSON.stringify('<p>' + group + '(3)</p><p>' + marker + '</p><p>最近群消息一</p><p>最近群消息二</p>') + ';' +
    '});' +
    'document.querySelector("svg").addEventListener("click",()=>{' +
    'if(window.ignoreSvgClick)return;' +
    'const editor=document.querySelector("[contenteditable]");window.sent=editor.innerText;editor.innerText=""' +
    '});' +
    'document.querySelector("input[type=file]").addEventListener("change",e=>{' +
    'window.preview=e.currentTarget.files[0].name;document.querySelector(".semi-modal-content").hidden=false;' +
    '});' +
    'document.querySelector(".MsgInputSendFileModalbtnSure").addEventListener("click",e=>{' +
    'window.sentImage=window.preview;e.currentTarget.parentElement.hidden=true;' +
    '});' +
    'document.querySelector("[contenteditable]").addEventListener("keydown",e=>{' +
    'if(e.key==="Enter"&&!window.ignoreEnter){' +
    'e.preventDefault();const editor=e.currentTarget;window.sent=editor.innerText;editor.innerText=""' +
    '}' +
    '});</script>';

const browser = await launchProfile();
try {
    let navigations = 0;
    await browser.route('https://www.douyin.com/**', async route => {
        const url = new URL(route.request().url());
        if (route.request().isNavigationRequest()) navigations += 1;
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

    const verifiedHeader = await verifyGroup(page, route);
    const warmNavigationCount = navigations;
    await submitText(page, route, '复用群页一', { verifiedHeader });
    await submitText(page, route, '复用群页二', { verifiedHeader });
    assert.equal(navigations, warmNavigationCount);
    assert.equal(await page.evaluate(() => window.sent), '复用群页二');
    const image = { name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from('fixture') };
    assert.equal(typeof await submitImage(page, route, image, {
        verifiedHeader,
        beforeClick: () => { beforeClickCalled = 'image'; },
    }), 'number');
    assert.equal(beforeClickCalled, 'image');
    assert.equal(await page.evaluate(() => window.sentImage), image.name);
    assert.equal(navigations, warmNavigationCount);
    const gif = Buffer.from(
        'R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBFAABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7',
        'base64',
    );
    let converted;
    await submitImage(page, route, { name: 'two-frames.gif', mimeType: 'image/gif', buffer: gif }, {
        verifiedHeader,
        beforeClick: file => { converted = file; },
    });
    assert.equal(converted.mimeType, 'image/png');
    assert.equal(await page.evaluate(() => window.sentImage), 'onebots-image.png');
    const pixel = await page.evaluate(async source => {
        const bytes = Uint8Array.from(atob(source), character => character.charCodeAt(0));
        const frame = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        context.drawImage(frame, 0, 0);
        frame.close();
        return [...context.getImageData(0, 0, 1, 1).data];
    }, converted.buffer.toString('base64'));
    assert.deepEqual(pixel, [255, 0, 0, 255]);

    await page.evaluate(() => document.querySelector('body > p').textContent = '另一个群(3)');
    await submitText(page, route, '重新校验群页', { verifiedHeader });
    assert.equal(navigations, warmNavigationCount + 2);
    assert.equal(await page.evaluate(() => window.sent), '重新校验群页');

    let diag;
    await page.evaluate(() => { window.ignoreSvgClick = true; window.ignoreEnter = false; window.sent = ''; });
    await submitText(page, route, '回车兜底测试', {
        verifiedHeader,
        onSubmitDiag: info => { diag = info; },
    });
    assert.equal(await page.evaluate(() => window.sent), '回车兜底测试');
    assert.equal(diag?.usedFallback, 'enter');

    await page.evaluate(() => { window.ignoreSvgClick = true; window.ignoreEnter = true; });
    await assert.rejects(
        submitText(page, route, '无法清空测试', { verifiedHeader }),
        /message_submit_not_cleared/,
    );
    await page.evaluate(() => {
        window.ignoreSvgClick = false;
        window.ignoreEnter = false;
        document.querySelector('[contenteditable]').innerText = '';
    });

    const beforeSwitchNavs = navigations;
    await submitText(page, route, '私聊切换测试', {
        target: { kind: 'private', name: peerName, marker: '' },
        anchors: ['私聊最近一句'],
        verifiedHeader,
        allowInPageSwitch: true,
    });
    assert.equal(navigations, beforeSwitchNavs);
    assert.equal(await page.evaluate(() => window.sent), '私聊切换测试');

    await submitText(page, route, '切回群聊测试', {
        verifiedHeader,
        allowInPageSwitch: true,
    });
    assert.equal(navigations, beforeSwitchNavs);
    assert.equal(await page.evaluate(() => window.sent), '切回群聊测试');
    console.log('离线浏览器检查通过：确认连续发送复用群页、输入/清空校验、回车兜底、群/私聊同页切换及群页变化后重验。');
} finally {
    await browser.close();
}
