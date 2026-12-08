import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { browserState } from './config.mjs';
import { maxOutgoingImageBytes } from './image.mjs';
import { normalizeText } from './text.mjs';

export const selfUrl = 'https://www.douyin.com/user/self';
const chatUrl = 'https://www.douyin.com/chat';
const item = '[data-e2e="conversation-item"]';
const title = '.conversationConversationItemtitle';
const current = '.conversationConversationItemcurConversation ' + title;
const messageList = '.messageMessageListlist';
const excludedHeaderContainers = `${messageList}, ${item}`;
const editorSelector = '[data-e2e="msg-input"] [data-slate-editor="true"], ' +
    '[data-slate-editor="true"][contenteditable="true"], ' +
    '[contenteditable="true"][data-placeholder="发送消息"]';

function escapeRegexp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function pollUntil(page, check, timeoutMs, signal) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
        if (signal?.aborted) return false;
        try {
            if (await check()) return true;
        } catch (error) {
            if (page.isClosed()) throw error;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        try {
            await sleep(Math.min(200, remaining), undefined, signal ? { signal } : undefined);
        } catch (error) {
            if (signal?.aborted) return false;
            throw error;
        }
    }
}

export async function launchProfile() {
    await mkdir(browserState, { recursive: true, mode: 0o700 });
    return chromium.launchPersistentContext(join(browserState, 'profile'), {
        executablePath: process.env.DOUYIN_CHROMIUM || '/usr/bin/chromium',
        headless: true,
        locale: 'zh-CN',
        viewport: { width: 1280, height: 800 },
    });
}

export async function accountMatches(page, route) {
    const heading = page.getByRole('heading', { name: route.accountName, exact: true });
    if (await heading.count() !== 1 || !await heading.first().isVisible()) return false;
    const id = new RegExp('抖音号\\s*[：:]\\s*' + escapeRegexp(route.publicId) + '(?![A-Za-z0-9._-])');
    return id.test(await page.locator('body').innerText({ timeout: 2500 }));
}

export async function waitForAccount(page, route, timeoutMs = 5000, signal) {
    return pollUntil(page, () => accountMatches(page, route), timeoutMs, signal);
}

async function countHeaderMatches(page, headerPattern) {
    const candidates = page.getByText(headerPattern).filter({ visible: true });
    return candidates.evaluateAll(
        (elements, excludedSelector) => elements.filter(el => !el.closest(excludedSelector)).length,
        excludedHeaderContainers,
    );
}

function resolveTarget(route, target) {
    if (target && typeof target === 'object' && target.name) {
        return {
            kind: target.kind === 'private' ? 'private' : 'group',
            name: String(target.name).trim(),
            marker: typeof target.marker === 'string' ? target.marker.trim() : '',
            thread: typeof target.thread === 'string' ? target.thread.trim() : '',
        };
    }
    return {
        kind: 'group',
        name: String(route.group ?? '').trim(),
        marker: typeof route.groupMarker === 'string' ? route.groupMarker.trim() : '',
        thread: typeof route.thread === 'string' ? route.thread.trim() : '',
    };
}

function buildHeaderPattern(target) {
    const escaped = escapeRegexp(target.name);
    if (target.kind === 'private') {
        return new RegExp('^\\s*' + escaped + '\\s*$');
    }
    return new RegExp('^\\s*' + escaped + '\\s*[（(]\\s*\\d+\\s*[）)]\\s*$');
}

async function conversationMatches(page, targetName, headerPattern) {
    const selected = page.locator(current);
    return await countHeaderMatches(page, headerPattern) === 1 && await selected.count() === 1
        && (await selected.innerText({ timeout: 2000 })).trim() === targetName;
}

async function matchesConversationAnchor(page, target, anchors = []) {
    const list = page.locator(messageList);
    if (await list.count() !== 1 || !await list.isVisible()) return false;
    const staticMarker = target.marker;
    if (staticMarker) {
        const hit = list.getByText(staticMarker, { exact: true }).filter({ visible: true });
        if (await hit.count() > 0) return true;
    }
    const candidates = [...new Set(anchors.map(v => typeof v === 'string' ? v.trim() : '').filter(Boolean))];
    if (!candidates.length) {
        // Private chats may have no cached messages yet before the first reply; require marker if configured.
        return target.kind === 'private' && !staticMarker;
    }
    let matched = 0;
    let matchedLong = false;
    for (const anchor of candidates) {
        const hit = list.getByText(anchor, { exact: true }).filter({ visible: true });
        if (await hit.count() > 0) {
            matched += 1;
            if (anchor.length >= 8) matchedLong = true;
            if (matched >= 2) return true;
            if (target.kind === 'private' && matched >= 1) return true;
        }
    }
    return candidates.length === 1 && matched === 1 && matchedLong;
}

async function selectConversationOnChatPage(page, target, anchors = []) {
    const name = escapeRegexp(target.name);
    const rows = page.locator(item).filter({
        has: page.locator(title).filter({ hasText: new RegExp('^\\s*' + name + '\\s*$') }),
    });
    await rows.first().waitFor({ state: 'visible', timeout: 20000 });
    if (await rows.count() !== 1) {
        throw new Error(target.kind === 'private' ? 'conversation_name_not_unique' : 'group_name_not_unique');
    }
    await rows.click({ timeout: 3000 });
    const headerPattern = buildHeaderPattern(target);
    const verified = await pollUntil(
        page,
        async () => await conversationMatches(page, target.name, headerPattern)
            && await matchesConversationAnchor(page, target, anchors),
        4000,
    );
    if (!verified) {
        throw new Error(target.kind === 'private' ? 'conversation_binding_not_verified' : 'group_binding_not_verified');
    }
    return headerPattern;
}

export async function verifyTarget(page, route, targetInput, anchors = []) {
    const target = resolveTarget(route, targetInput);
    await page.goto(selfUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
    if (!await waitForAccount(page, route, 5000)) throw new Error('browser_account_not_verified');

    await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
    return selectConversationOnChatPage(page, target, anchors);
}

export async function verifyGroup(page, route, anchors = []) {
    return verifyTarget(page, route, null, anchors);
}

async function readEditorText(editor) {
    const raw = await editor.innerText({ timeout: 2500 });
    return normalizeText(raw.replace(/[\u200B-\u200D\uFEFF]/g, ''));
}

async function focusEditor(editor) {
    await editor.click({ force: true, timeout: 2500 }).catch(() => {});
    if (!await editor.evaluate(element => document.activeElement === element)) {
        await editor.focus({ timeout: 2500 });
    }
    const focused = await editor.evaluate(element => {
        if (document.activeElement !== element) return false;
        const selection = window.getSelection?.();
        if (selection && (selection.rangeCount === 0 || !element.contains(selection.anchorNode))) {
            const range = document.createRange();
            range.selectNodeContents(element);
            range.collapse(false);
            selection.removeAllRanges();
            selection.addRange(range);
        }
        return true;
    });
    if (!focused) throw new Error('message_editor_not_focused');
}

async function resolveSubmissionTarget(page, route, options) {
    const target = resolveTarget(route, options.target);
    const desiredHeader = buildHeaderPattern(target);
    const onChatPage = (() => {
        try {
            const parsed = new URL(page.url());
            return parsed.origin === new URL(chatUrl).origin && parsed.pathname === '/chat';
        } catch {
            return false;
        }
    })();
    const accountVerified = Boolean(options.verifiedHeader || options.accountVerified);
    let reused = false;
    let headerPattern;
    if (accountVerified && onChatPage
        && await conversationMatches(page, target.name, desiredHeader)
        && await matchesConversationAnchor(page, target, options.anchors)) {
        reused = true;
        headerPattern = desiredHeader;
    } else if (accountVerified && onChatPage && options.allowInPageSwitch) {
        try {
            headerPattern = await selectConversationOnChatPage(page, target, options.anchors);
            reused = true;
        } catch {
            headerPattern = await verifyTarget(page, route, target, options.anchors);
        }
    } else {
        headerPattern = await verifyTarget(page, route, target, options.anchors);
    }
    return { target, headerPattern, reused };
}

async function encodeGifAsPng(page, gif) {
    const encoded = await page.evaluate(async (source) => {
        const binary = atob(source);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const frame = await createImageBitmap(new Blob([bytes], { type: 'image/gif' }));
        try {
            const scale = Math.min(1, 1024 / Math.max(frame.width, frame.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(frame.width * scale));
            canvas.height = Math.max(1, Math.round(frame.height * scale));
            canvas.getContext('2d').drawImage(frame, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/png').slice('data:image/png;base64,'.length);
        } finally {
            frame.close();
        }
    }, gif.buffer.toString('base64'));
    const buffer = Buffer.from(encoded, 'base64');
    if (!buffer.length || buffer.length > maxOutgoingImageBytes) throw new Error('cloud_group_image_too_large');
    return { name: 'onebots-image.png', mimeType: 'image/png', buffer };
}

export async function submitImage(page, route, image, options = {}) {
    const { target, headerPattern } = await resolveSubmissionTarget(page, route, options);
    const file = image.mimeType === 'image/gif' ? await encodeGifAsPng(page, image) : image;
    const editor = page.locator(editorSelector).filter({ visible: true });
    const upload = page.locator(
        '.componentsRightPanelinputArea .MsgInputFileUploadim-saas-fileUploader input.semi-upload-hidden-input',
    );
    const confirm = page.locator('.semi-modal-content button.MsgInputSendFileModalbtnSure')
        .filter({ visible: true });
    if (await readEditorText(editor) || await confirm.count()) throw new Error('editor_has_draft');
    if (await upload.count() !== 1) throw new Error('image_upload_input_not_found');
    if (!await conversationMatches(page, target.name, headerPattern)) throw new Error('conversation_changed');
    await upload.setInputFiles(file, { timeout: 3000 });
    await confirm.waitFor({ state: 'visible', timeout: 5000 });
    if ((await confirm.innerText()).trim() !== '发送（1）') throw new Error('image_preview_not_verified');
    if (!await conversationMatches(page, target.name, headerPattern)) throw new Error('conversation_changed');
    options.signal?.throwIfAborted();
    options.beforeClick?.(file);
    const submittedAt = Date.now();
    await confirm.click({ timeout: 3000 });
    return submittedAt;
}

export async function submitText(page, route, text, options = {}) {
    const expected = normalizeText(text);
    const { target, headerPattern, reused } = await resolveSubmissionTarget(page, route, options);
    const editor = page.locator(editorSelector).filter({ visible: true });
    const button = page.locator('svg.e2e-send-msg-btn').filter({ visible: true });
    if (await readEditorText(editor)) {
        throw new Error('editor_has_draft');
    }

    let inserted = false;
    let insertMethod = 'insertText';
    for (let attempt = 0; attempt < 2; attempt += 1) {
        await focusEditor(editor);
        if (attempt === 0) {
            await page.keyboard.insertText(text);
        } else {
            insertMethod = 'type';
            await page.keyboard.type(text, { delay: 10 });
        }
        if (await pollUntil(page, async () => await readEditorText(editor) === expected, 600)) {
            inserted = true;
            break;
        }
        const currentText = await readEditorText(editor);
        if (currentText) {
            console.warn('[douyin-web] Editor text mismatch after insert:', {
                attempt, expectedLen: expected.length, actualLen: currentText.length,
            });
            throw new Error('editor_text_not_inserted');
        }
    }
    if (!inserted) {
        console.warn('[douyin-web] Editor remained empty after insert:', {
            expectedLen: expected.length, reused,
        });
        throw new Error('editor_text_not_inserted');
    }

    if (!await conversationMatches(page, target.name, headerPattern)) throw new Error('conversation_changed');
    await options.beforeClick?.();
    options.signal?.throwIfAborted();
    const submittedAt = Date.now();
    await button.click({ timeout: 3000 });

    let cleared = await pollUntil(page, async () => !(await readEditorText(editor)), 1200);
    let usedFallback = null;
    if (!cleared) {
        const remaining = await readEditorText(editor);
        if (remaining === expected) {
            if (!await conversationMatches(page, target.name, headerPattern)) {
                throw new Error('conversation_changed');
            }
            usedFallback = 'enter';
            await focusEditor(editor);
            await page.keyboard.press('Enter');
            cleared = await pollUntil(page, async () => !(await readEditorText(editor)), 1000);
        }
    }
    if (!cleared) {
        const remaining = await readEditorText(editor);
        if (remaining === expected) {
            if (!await conversationMatches(page, target.name, headerPattern)) {
                throw new Error('conversation_changed');
            }
            usedFallback = 'force-click';
            await button.click({ force: true, timeout: 3000 });
            cleared = await pollUntil(page, async () => !(await readEditorText(editor)), 1000);
        }
    }
    if (!cleared) {
        const remainingLen = (await readEditorText(editor)).length;
        console.warn('[douyin-web] Editor did not clear after submit:', {
            expectedLen: expected.length, remainingLen, reused, insertMethod, usedFallback,
        });
        throw new Error('message_submit_not_cleared');
    }
    options.onSubmitDiag?.({ reused, insertMethod, usedFallback, cleared, kind: target.kind });
    return submittedAt;
}
