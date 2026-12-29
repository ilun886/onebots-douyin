import { strict as assert } from 'node:assert';
import {
    detectPageBlocker,
    dismissTransientPopups,
    isChatSessionHealthy,
    launchProfile,
    openPinnedGroupOnChat,
    submitImage,
    submitText,
    verifyGroup,
} from '../src/browser.mjs';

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
    'if(window.requireKeydown&&!window.sawRealKeydown)return;' +
    'const editor=document.querySelector("[contenteditable]");window.sent=editor.innerText;editor.innerText=""' +
    '});' +
    'document.querySelector("input[type=file]").addEventListener("change",e=>{' +
    'window.preview=e.currentTarget.files[0].name;document.querySelector(".semi-modal-content").hidden=false;' +
    '});' +
    'document.querySelector(".MsgInputSendFileModalbtnSure").addEventListener("click",e=>{' +
    'if(window.ignoreAllImageClicks)return;' +
    'if(window.ignoreTrustedImageClick&&e.isTrusted)return;' +
    'window.sentImage=window.preview;e.currentTarget.parentElement.hidden=true;' +
    '});' +
    'document.querySelector(".MsgInputSendFileModalbtnSure").addEventListener("keydown",e=>{' +
    'if(e.key==="Enter"&&!window.ignoreAllImageClicks){' +
    'window.sentImage=window.preview;e.currentTarget.parentElement.hidden=true;' +
    '}' +
    '});' +
    'document.querySelector("[contenteditable]").addEventListener("keydown",e=>{' +
    'if(e.key&&e.key.length===1&&!e.ctrlKey&&!e.metaKey)window.sawRealKeydown=true;' +
    'if(e.key==="Enter"&&!window.ignoreEnter&&(!window.requireKeydown||window.sawRealKeydown)){' +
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

    let retypeDiag;
    await page.evaluate(() => {
        window.ignoreSvgClick = false;
        window.ignoreEnter = false;
        window.requireKeydown = true;
        window.sawRealKeydown = false;
        window.sent = '';
    });
    await submitText(page, route, 'retype兜底', {
        verifiedHeader,
        onSubmitDiag: info => { retypeDiag = info; },
    });
    assert.equal(await page.evaluate(() => window.sent), 'retype兜底');
    assert.equal(retypeDiag?.usedFallback, 'retype');
    assert.equal(retypeDiag?.insertMethod, 'type');
    await page.evaluate(() => { window.requireKeydown = false; });

    await page.evaluate(() => { window.ignoreSvgClick = true; window.ignoreEnter = true; });
    await assert.rejects(
        submitText(page, route, '无法清空测试', { verifiedHeader }),
        error => error?.message === 'message_submit_not_cleared' && error?.editorUnchanged === true,
    );
    await page.evaluate(() => {
        window.ignoreSvgClick = false;
        window.ignoreEnter = false;
        document.querySelector('[contenteditable]').innerText = '';
    });

    const beforeHealthNavs = navigations;
    assert.equal(await isChatSessionHealthy(page, route, ['最近群消息一', '最近群消息二']), true);
    assert.equal(navigations, beforeHealthNavs);

    // Simulate Douyin rendering emoji as <img> nodes splitting the message text.
    await page.evaluate(() => {
        document.querySelector('.messageMessageListlist').innerHTML =
            '<p><span>（鱼）今天心情很好</span><img alt="🐟"><span>准备睡午觉</span></p>' +
            '<p><span>（鱼）刚刚发了表情包</span><img alt="😤"><span>别催啦</span></p>';
    });
    const emojiRoute = { ...route, groupMarker: '已滑出窗口的旧标记' };
    const emojiAnchors = ['（鱼）今天心情很好🐟准备睡午觉', '（鱼）刚刚发了表情包😤别催啦'];
    assert.equal(await isChatSessionHealthy(page, emojiRoute, emojiAnchors), true);
    await submitText(page, emojiRoute, '表情锚点测试', {
        verifiedHeader,
        anchors: emojiAnchors,
    });
    assert.equal(await page.evaluate(() => window.sent), '表情锚点测试');
    assert.equal(navigations, beforeHealthNavs);
    await page.evaluate((m) => {
        document.querySelector('.messageMessageListlist').innerHTML =
            '<p>' + m + '</p><p>最近群消息一</p><p>最近群消息二</p>';
    }, marker);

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

    // Verify stamped hot-path skips bubble re-scan and uses merged single evaluate pre-check.
    await submitText(page, route, '热聊盖章极速测试', {
        verifiedHeader,
        sessionVerified: true,
        preferChatOnly: true,
    });
    assert.equal(navigations, beforeSwitchNavs);
    assert.equal(await page.evaluate(() => window.sent), '热聊盖章极速测试');

    // Verify "登录后查看更多" does NOT false-trigger NEED_LOGIN when chat page is active.
    await page.evaluate(() => {
        const footer = document.createElement('div');
        footer.id = 'benign-footer';
        footer.textContent = '登录后查看更多精彩内容';
        document.body.appendChild(footer);
    });
    assert.equal(await detectPageBlocker(page), null);

    // Verify popup dismissal closes "是否保存登录信息？".
    await page.evaluate(() => {
        const modal = document.createElement('div');
        modal.id = 'save-login-modal';
        modal.className = 'semi-modal-content';
        modal.innerHTML = '<div>是否保存登录信息？</div><button id="dismiss-save">以后再说</button>';
        document.body.appendChild(modal);
        document.getElementById('dismiss-save').addEventListener('click', () => modal.remove());
    });
    assert.equal(await dismissTransientPopups(page), true);
    assert.equal(await page.evaluate(() => Boolean(document.getElementById('save-login-modal'))), false);

    // Verify RISK_CONTROL takes priority over NEED_LOGIN.
    await page.evaluate(() => {
        const modal = document.createElement('div');
        modal.id = 'risk-modal';
        modal.className = 'semi-modal-content';
        modal.textContent = '请完成安全验证，拖动滑块继续';
        document.body.appendChild(modal);
    });
    await assert.rejects(detectPageBlocker(page), err => err?.code === 'RISK_CONTROL');
    await page.evaluate(() => document.getElementById('risk-modal')?.remove());

    // Verify submitImage js-pointer fallback when normal trusted click is swallowed.
    let imgFallbackDiag;
    await page.evaluate(() => {
        window.ignoreTrustedImageClick = true;
        window.ignoreAllImageClicks = false;
        window.sentImage = '';
    });
    await submitImage(page, route, image, {
        verifiedHeader,
        onSubmitDiag: info => { imgFallbackDiag = info; },
    });
    assert.equal(await page.evaluate(() => window.sentImage), image.name);
    assert.equal(imgFallbackDiag?.usedFallback, 'js-pointer');
    assert.equal(imgFallbackDiag?.modalClosed, true);

    // Verify submitImage throws image_submit_not_cleared with modalStillOpen when modal never closes.
    await page.evaluate(() => {
        window.ignoreTrustedImageClick = false;
        window.ignoreAllImageClicks = true;
        window.sentImage = '';
    });
    await assert.rejects(
        submitImage(page, route, image, { verifiedHeader }),
        error => error?.message === 'image_submit_not_cleared' && error?.modalStillOpen === true,
    );
    await page.evaluate(() => {
        window.ignoreAllImageClicks = false;
        document.querySelector('.semi-modal-content').hidden = true;
    });

    // Verify openPinnedGroupOnChat opens /chat directly without visiting /user/self.
    const beforePinnedNavs = navigations;
    await page.goto('about:blank');
    await openPinnedGroupOnChat(page, route, ['最近群消息一', '最近群消息二']);
    assert.equal(navigations, beforePinnedNavs + 1);

    console.log('离线浏览器检查通过：确认连续发送复用群页、输入/清空校验、回车兜底、热聊盖章、弹窗关闭、风控检测及直开置顶群。');
} finally {
    await browser.close();
}
