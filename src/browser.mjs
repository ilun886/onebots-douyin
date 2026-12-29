import { chmod, mkdir, writeFile } from 'node:fs/promises';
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

async function pollUntil(page, check, timeoutMs, signal, intervalMs = 50) {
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
            await sleep(Math.min(intervalMs, remaining), undefined, signal ? { signal } : undefined);
        } catch (error) {
            if (signal?.aborted) return false;
            throw error;
        }
    }
}

const analyticsHosts = new Set([
    'mcs.snssdk.com',
    'mon.zijieapi.com',
    'mon.snssdk.com',
    'log.snssdk.com',
    'log.bytedance.com',
    'apmplus.volces.com',
]);

const blockedResourceTypes = new Set(['media', 'font', 'image']);

const riskControlPattern = /(安全验证|完成验证|验证身份|拖动滑块|请完成下列验证|滑块验证)/;
const needLoginPattern = /(扫码登录|验证码登录|密码登录)/;

function shouldAbortRequest(request) {
    const url = request.url();
    if (url.startsWith('blob:') || url.startsWith('data:')) return false;
    const type = request.resourceType();
    if (blockedResourceTypes.has(type)) return true;
    try {
        const host = new URL(url).hostname.toLowerCase();
        if (analyticsHosts.has(host)) return true;
    } catch {
        // Ignore malformed URLs.
    }
    return false;
}

export async function launchProfile(options = {}) {
    await mkdir(browserState, { recursive: true, mode: 0o700 });
    const blockResources = options.blockResources !== false;
    const context = await chromium.launchPersistentContext(join(browserState, 'profile'), {
        executablePath: process.env.DOUYIN_CHROMIUM || '/usr/bin/chromium',
        headless: true,
        locale: 'zh-CN',
        viewport: { width: 1280, height: 800 },
        args: [
            '--disable-dev-shm-usage',
            '--disable-blink-features=AutomationControlled',
            '--disable-gpu',
            '--renderer-process-limit=1',
            '--mute-audio',
        ],
    });
    if (blockResources) {
        await context.route('**/*', route => {
            if (shouldAbortRequest(route.request())) {
                return route.abort().catch(() => {});
            }
            return route.continue().catch(() => {});
        });
    }
    return context;
}

export async function dismissTransientPopups(page) {
    try {
        return await page.evaluate(() => {
            const isVisible = el => {
                if (!el || el.closest?.('[hidden]')) return false;
                if (el.getClientRects().length === 0) return false;
                const style = window.getComputedStyle(el);
                return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
            };
            const containers = [...document.querySelectorAll(
                '.semi-modal-content, .semi-popover-content, [role="dialog"], [class*="modal"], [class*="Modal"]',
            )].filter(isVisible);
            let dismissed = false;
            for (const box of containers) {
                const text = String(box.innerText ?? '');
                if (!/是否保存登录信息|保存登录信息/.test(text)) continue;
                const candidates = [...box.querySelectorAll('button, [role="button"], span, div, svg')].filter(isVisible);
                const dismissBtn = candidates.find(el => /^(以后再说|暂不保存|取消|关闭|不保存|×|✕)$/.test(String(el.innerText ?? '').trim()))
                    || box.querySelector('[aria-label="close"], .semi-modal-close');
                if (dismissBtn) {
                    dismissBtn.click();
                    dismissed = true;
                }
            }
            return dismissed;
        });
    } catch {
        return false;
    }
}

export async function detectPageBlocker(page) {
    const result = await page.evaluate(({ riskSource, loginSource, editorSel }) => {
        const isVisible = el => {
            if (!el || el.closest?.('[hidden]')) return false;
            if (el.getClientRects().length === 0) return false;
            const style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        };
        const riskRe = new RegExp(riskSource);
        const loginRe = new RegExp(loginSource);

        // Priority 1: risk control / captcha overlays or visible prompts
        const captchaNodes = [...document.querySelectorAll(
            '.secsdk-captcha-drag-icon, [id*="captcha"], [class*="captcha"], [class*="Captcha"], iframe[src*="verify"], iframe[src*="captcha"]',
        )].filter(isVisible);
        if (captchaNodes.length > 0) return 'RISK_CONTROL';

        const modalSelectors = '.semi-modal-content, .semi-portal [role="dialog"], [role="dialog"], [class*="verify"], [class*="Verify"], [class*="login"], [class*="Login"]';
        const modals = [...document.querySelectorAll(modalSelectors)].filter(isVisible);
        for (const modal of modals) {
            const text = String(modal.innerText ?? '');
            if (riskRe.test(text)) return 'RISK_CONTROL';
        }
        const bodyText = String(document.body?.innerText ?? '');
        if (riskRe.test(bodyText)) return 'RISK_CONTROL';

        // Priority 2: explicit login gate (exclude normal "登录后查看更多" footer/header)
        const hasVisibleEditor = [...document.querySelectorAll(editorSel)].some(isVisible);
        if (!hasVisibleEditor) {
            for (const modal of modals) {
                if (loginRe.test(String(modal.innerText ?? ''))) return 'NEED_LOGIN';
            }
            if (loginRe.test(bodyText)) return 'NEED_LOGIN';
        }
        return null;
    }, {
        riskSource: riskControlPattern.source,
        loginSource: needLoginPattern.source,
        editorSel: editorSelector,
    });
    if (result) {
        const err = new Error(result);
        err.code = result;
        throw err;
    }
    return null;
}

export async function captureBlockerScreenshot(page, filename = 'last-blocker.png') {
    try {
        await mkdir(browserState, { recursive: true, mode: 0o700 });
        const png = join(browserState, filename);
        const buf = await page.screenshot({ timeout: 3000 });
        await writeFile(png, buf, { mode: 0o600 });
        await chmod(png, 0o600);
        return png;
    } catch {
        return null;
    }
}

async function dispatchPointerClick(locator, includeParent = false) {
    return locator.first().evaluate((el, alsoParent) => {
        const fire = target => {
            if (!target) return;
            const rect = target.getBoundingClientRect();
            const clientX = Math.round(rect.left + rect.width / 2);
            const clientY = Math.round(rect.top + rect.height / 2);
            const base = { bubbles: true, cancelable: true, composed: true, clientX, clientY, button: 0 };
            if (typeof PointerEvent === 'function') {
                target.dispatchEvent(new PointerEvent('pointerover', { ...base, buttons: 0 }));
                target.dispatchEvent(new PointerEvent('pointerdown', { ...base, buttons: 1 }));
            }
            target.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
            if (typeof PointerEvent === 'function') {
                target.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0 }));
            }
            target.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
            target.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }));
        };
        fire(el);
        if (alsoParent && el.parentElement && el.parentElement !== document.body) {
            fire(el.parentElement);
        }
    }, includeParent);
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

function isOnChatUrl(page) {
    try {
        const parsed = new URL(page.url());
        return parsed.origin === new URL(chatUrl).origin && parsed.pathname === '/chat';
    } catch {
        return false;
    }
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

async function inspectConversationState(page, target, headerPattern, anchors = [], checkAnchors = true) {
    const candidates = checkAnchors
        ? [...new Set(anchors.map(v => typeof v === 'string' ? normalizeText(v) : '').filter(Boolean))]
        : [];
    return page.evaluate(({
        targetName,
        headerSource,
        headerFlags,
        staticMarker,
        anchorList,
        kind,
        shouldCheckAnchors,
        currentSelector,
        messageListSelector,
        excludedSelector,
        editorSel,
    }) => {
        const norm = value => String(value ?? '').replace(/\u00A0/g, ' ').trim();
        const emojiRe = /[\uD800-\uDFFF\u2600-\u27BF\uFE0F\u200D]/g;
        const stripEmoji = value => norm(String(value ?? '').replace(emojiRe, ''));
        const isVisible = el => {
            if (!el || el.closest?.('[hidden]')) return false;
            if (el.getClientRects().length === 0) return false;
            const style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        };

        const selectedNodes = [...document.querySelectorAll(currentSelector)];
        const selectedOk = selectedNodes.length === 1
            && isVisible(selectedNodes[0])
            && norm(selectedNodes[0].innerText) === targetName;

        let headerMatchCount = 0;
        if (selectedOk) {
            const headerRe = new RegExp(headerSource, headerFlags);
            const candidates = document.body
                ? document.body.querySelectorAll('h1, h2, h3, h4, p, span, div, header')
                : [];
            const matchedElements = [];
            for (const el of candidates) {
                if (el.children.length > 4) continue;
                if (el.closest(excludedSelector)) continue;
                if (!isVisible(el)) continue;
                const text = norm(el.innerText);
                if (!text || text.length > targetName.length + 32) continue;
                if (headerRe.test(text)) matchedElements.push(el);
            }
            for (const el of matchedElements) {
                const hasMatchedChild = matchedElements.some(other => other !== el && el.contains(other));
                if (!hasMatchedChild) headerMatchCount += 1;
            }
        }
        const conversationOk = selectedOk && headerMatchCount === 1;
        const editorVisible = [...document.querySelectorAll(editorSel)].some(isVisible);

        if (!shouldCheckAnchors) {
            return { conversationOk, anchorOk: true, editorVisible };
        }
        if (!conversationOk) {
            return { conversationOk: false, anchorOk: false, editorVisible };
        }

        const lists = [...document.querySelectorAll(messageListSelector)];
        if (lists.length !== 1 || !isVisible(lists[0])) {
            return { conversationOk: true, anchorOk: false, editorVisible };
        }
        const listEl = lists[0];
        const exactTexts = new Set();
        const strippedTexts = new Set();
        const addText = raw => {
            const cleaned = norm(raw);
            if (!cleaned) return;
            exactTexts.add(cleaned);
            const stripped = stripEmoji(cleaned);
            if (stripped) strippedTexts.add(stripped);
        };

        // Read only the bottom 30 message containers instead of scanning every descendant node.
        let container = listEl;
        for (let depth = 0; depth < 3; depth += 1) {
            if (container.children.length === 1 && container.firstElementChild.children.length > 1) {
                container = container.firstElementChild;
            } else {
                break;
            }
        }
        const tailChildren = [...container.children].slice(-30);
        for (const child of tailChildren) {
            if (!isVisible(child)) continue;
            const raw = String(child.innerText ?? '');
            addText(raw);
            for (const line of raw.split(/\r?\n/)) {
                addText(line);
            }
        }
        if (tailChildren.length === 0) {
            for (const line of String(listEl.innerText ?? '').split(/\r?\n/).slice(-40)) {
                addText(line);
            }
        }

        if (staticMarker && exactTexts.has(staticMarker)) {
            return { conversationOk: true, anchorOk: true, editorVisible };
        }
        if (!anchorList.length) {
            return {
                conversationOk: true,
                anchorOk: kind === 'private' && !staticMarker,
                editorVisible,
            };
        }

        let matched = 0;
        let matchedLong = false;
        for (const anchor of anchorList) {
            const stripped = stripEmoji(anchor);
            const hasEmoji = stripped !== anchor;
            const hit = exactTexts.has(anchor)
                || (hasEmoji && stripped.length >= 6 && strippedTexts.has(stripped));
            if (hit) {
                matched += 1;
                if (anchor.length >= 8) matchedLong = true;
                if (matched >= 2 || matchedLong || (kind === 'private' && matched >= 1)) {
                    return { conversationOk: true, anchorOk: true, editorVisible };
                }
            }
        }
        return { conversationOk: true, anchorOk: false, editorVisible };
    }, {
        targetName: target.name,
        headerSource: headerPattern.source,
        headerFlags: headerPattern.flags,
        staticMarker: target.marker,
        anchorList: candidates,
        kind: target.kind,
        shouldCheckAnchors: checkAnchors,
        currentSelector: current,
        messageListSelector: messageList,
        excludedSelector: excludedHeaderContainers,
        editorSel: editorSelector,
    });
}

async function conversationMatches(page, targetName, headerPattern) {
    const state = await inspectConversationState(
        page,
        { kind: 'group', name: targetName, marker: '', thread: '' },
        headerPattern,
        [],
        false,
    );
    return state.conversationOk;
}

export async function isChatSessionHealthy(page, route, anchors = []) {
    if (page.isClosed() || !isOnChatUrl(page)) return false;
    const target = resolveTarget(route, null);
    const headerPattern = buildHeaderPattern(target);
    try {
        const state = await inspectConversationState(page, target, headerPattern, anchors, true);
        return state.conversationOk && state.anchorOk && state.editorVisible;
    } catch {
        return false;
    }
}

async function selectConversationOnChatPage(page, target, anchors = []) {
    await dismissTransientPopups(page);
    await detectPageBlocker(page);
    const name = escapeRegexp(target.name);
    const rows = page.locator(item).filter({
        has: page.locator(title).filter({ hasText: new RegExp('^\\s*' + name + '\\s*$') }),
    });
    try {
        await rows.first().waitFor({ state: 'visible', timeout: 20000 });
    } catch (error) {
        await dismissTransientPopups(page);
        await detectPageBlocker(page);
        throw error;
    }
    if (await rows.count() !== 1) {
        throw new Error(target.kind === 'private' ? 'conversation_name_not_unique' : 'group_name_not_unique');
    }
    const headerPattern = buildHeaderPattern(target);
    let clicked = false;
    try {
        await rows.first().click({ timeout: 3000 });
        clicked = true;
    } catch {
        clicked = false;
    }
    const quickSwitched = clicked && await pollUntil(
        page,
        async () => (await inspectConversationState(page, target, headerPattern, [], false)).conversationOk,
        900,
        undefined,
        80,
    );
    if (!quickSwitched) {
        await dismissTransientPopups(page);
        await dispatchPointerClick(rows.first(), false);
    }
    const verified = await pollUntil(
        page,
        async () => {
            const state = await inspectConversationState(page, target, headerPattern, anchors, true);
            return state.conversationOk && state.anchorOk;
        },
        8000,
        undefined,
        80,
    );
    if (!verified) {
        await detectPageBlocker(page);
        throw new Error(target.kind === 'private' ? 'conversation_binding_not_verified' : 'group_binding_not_verified');
    }
    return headerPattern;
}

export async function openPinnedGroupOnChat(page, route, anchors = [], targetInput = null) {
    const target = resolveTarget(route, targetInput);
    if (!isOnChatUrl(page)) {
        await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    }
    await dismissTransientPopups(page);
    await detectPageBlocker(page);
    return selectConversationOnChatPage(page, target, anchors);
}

export async function verifyTarget(page, route, targetInput, anchors = []) {
    const target = resolveTarget(route, targetInput);
    await page.goto(selfUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
    await dismissTransientPopups(page);
    await detectPageBlocker(page);
    if (!await waitForAccount(page, route, 5000)) {
        await detectPageBlocker(page);
        throw new Error('browser_account_not_verified');
    }

    await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
    return selectConversationOnChatPage(page, target, anchors);
}

export async function verifyGroup(page, route, anchors = []) {
    return verifyTarget(page, route, null, anchors);
}

async function prepareAndFocusEditorInPage(page, target, headerPattern) {
    return page.evaluate(({
        targetName,
        headerSource,
        headerFlags,
        currentSelector,
        excludedSelector,
        editorSel,
        riskSource,
        loginSource,
    }) => {
        const norm = value => String(value ?? '').replace(/\u00A0/g, ' ').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
        const isVisible = el => {
            if (!el || el.closest?.('[hidden]')) return false;
            if (el.getClientRects().length === 0) return false;
            const style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        };

        // 1. Check URL path
        if (location.pathname !== '/chat') {
            return { ok: false, reason: 'not_on_chat' };
        }

        // 2. Check risk control / login gate
        const riskRe = new RegExp(riskSource);
        const loginRe = new RegExp(loginSource);
        const captchaNodes = [...document.querySelectorAll(
            '.secsdk-captcha-drag-icon, [id*="captcha"], [class*="captcha"], [class*="Captcha"], iframe[src*="verify"], iframe[src*="captcha"]',
        )].filter(isVisible);
        if (captchaNodes.length > 0) return { ok: false, reason: 'RISK_CONTROL' };
        const bodyText = String(document.body?.innerText ?? '');
        if (riskRe.test(bodyText)) return { ok: false, reason: 'RISK_CONTROL' };

        const editors = [...document.querySelectorAll(editorSel)].filter(isVisible);
        if (editors.length === 0) {
            if (loginRe.test(bodyText)) return { ok: false, reason: 'NEED_LOGIN' };
            return { ok: false, reason: 'editor_not_visible' };
        }

        // 3. Check selected conversation and header
        const selectedNodes = [...document.querySelectorAll(currentSelector)];
        const selectedOk = selectedNodes.length === 1
            && isVisible(selectedNodes[0])
            && norm(selectedNodes[0].innerText) === targetName;
        if (!selectedOk) {
            return { ok: false, reason: 'conversation_mismatch' };
        }

        const headerRe = new RegExp(headerSource, headerFlags);
        const candidates = document.body
            ? document.body.querySelectorAll('h1, h2, h3, h4, p, span, div, header')
            : [];
        const matchedElements = [];
        for (const el of candidates) {
            if (el.children.length > 4) continue;
            if (el.closest(excludedSelector)) continue;
            if (!isVisible(el)) continue;
            const text = norm(el.innerText);
            if (!text || text.length > targetName.length + 32) continue;
            if (headerRe.test(text)) matchedElements.push(el);
        }
        let headerMatchCount = 0;
        for (const el of matchedElements) {
            const hasMatchedChild = matchedElements.some(other => other !== el && el.contains(other));
            if (!hasMatchedChild) headerMatchCount += 1;
        }
        if (headerMatchCount !== 1) {
            return { ok: false, reason: 'header_mismatch' };
        }

        // 4. Verify empty draft and focus editor
        const editor = editors[0];
        const draft = norm(editor.innerText);
        if (draft) {
            return { ok: false, reason: 'editor_has_draft', draftLen: draft.length };
        }
        if (document.activeElement !== editor) {
            editor.focus?.();
        }
        const selection = window.getSelection?.();
        if (selection && (selection.rangeCount === 0 || !editor.contains(selection.anchorNode))) {
            const range = document.createRange();
            range.selectNodeContents(editor);
            range.collapse(false);
            selection.removeAllRanges();
            selection.addRange(range);
        }
        return { ok: true, focused: document.activeElement === editor };
    }, {
        targetName: target.name,
        headerSource: headerPattern.source,
        headerFlags: headerPattern.flags,
        currentSelector: current,
        excludedSelector: excludedHeaderContainers,
        editorSel: editorSelector,
        riskSource: riskControlPattern.source,
        loginSource: needLoginPattern.source,
    });
}

async function waitForEditorState(page, mode, expected, timeoutMs) {
    return page.evaluate(({ editorSel, checkMode, targetText, waitMs }) => {
        const norm = value => String(value ?? '').replace(/\u00A0/g, ' ').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
        const isVisible = el => {
            if (!el || el.closest?.('[hidden]')) return false;
            if (el.getClientRects().length === 0) return false;
            const style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        };
        const getEditor = () => [...document.querySelectorAll(editorSel)].find(isVisible) || null;
        const matches = () => {
            const ed = getEditor();
            if (!ed) return false;
            const txt = norm(ed.innerText);
            return checkMode === 'empty' ? txt.length === 0 : txt === targetText;
        };
        if (matches()) return true;
        return new Promise(resolve => {
            let done = false;
            const finish = ok => {
                if (done) return;
                done = true;
                observer.disconnect();
                clearTimeout(timer);
                clearInterval(safetyTick);
                resolve(ok);
            };
            const targetNode = getEditor() || document.body;
            const observer = new MutationObserver(() => {
                if (matches()) finish(true);
            });
            observer.observe(targetNode, { childList: true, subtree: true, characterData: true });
            const safetyTick = setInterval(() => {
                if (matches()) finish(true);
            }, 120);
            const timer = setTimeout(() => finish(matches()), waitMs);
        });
    }, {
        editorSel: editorSelector,
        checkMode: mode,
        targetText: expected,
        waitMs: timeoutMs,
    });
}

async function clearEditor(page, editor) {
    await editor.fill('').catch(() => {});
    if (await waitForEditorState(page, 'empty', '', 150)) return true;
    await editor.evaluate(el => {
        el.focus?.();
        const selection = window.getSelection?.();
        if (selection) {
            const range = document.createRange();
            range.selectNodeContents(el);
            selection.removeAllRanges();
            selection.addRange(range);
        }
        try {
            document.execCommand('delete', false);
        } catch {
            // Fallback handled below.
        }
    }).catch(() => {});
    if (await waitForEditorState(page, 'empty', '', 250)) return true;
    await focusEditor(editor).catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    return waitForEditorState(page, 'empty', '', 250);
}

async function readEditorText(editor) {
    const raw = await editor.innerText({ timeout: 2500 });
    return normalizeText(raw.replace(/[\u200B-\u200D\uFEFF]/g, ''));
}

async function focusEditor(editor) {
    await editor.click({ force: true, timeout: 2500 }).catch(() => {});
    const focused = await editor.evaluate(element => {
        if (document.activeElement !== element) {
            element.focus?.();
        }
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
    if (!focused) {
        await editor.focus({ timeout: 2500 });
        const retryFocused = await editor.evaluate(element => document.activeElement === element);
        if (!retryFocused) throw new Error('message_editor_not_focused');
    }
}

async function resolveSubmissionTarget(page, route, options) {
    const target = resolveTarget(route, options.target);
    const desiredHeader = buildHeaderPattern(target);
    const onChatPage = isOnChatUrl(page);
    const accountVerified = Boolean(options.verifiedHeader || options.accountVerified || options.sessionVerified);
    let reused = false;
    let headerPattern;
    let prechecked = null;
    if (accountVerified && onChatPage) {
        if (options.sessionVerified) {
            prechecked = await prepareAndFocusEditorInPage(page, target, desiredHeader);
            if (prechecked.ok) {
                return { target, headerPattern: desiredHeader, reused: true, prechecked };
            }
            if (prechecked.reason === 'RISK_CONTROL' || prechecked.reason === 'NEED_LOGIN') {
                const err = new Error(prechecked.reason);
                err.code = prechecked.reason;
                throw err;
            }
            if (prechecked.reason === 'editor_has_draft') {
                throw new Error('editor_has_draft');
            }
        }
        const state = await inspectConversationState(page, target, desiredHeader, options.anchors, !options.sessionVerified);
        if (state.conversationOk && state.anchorOk) {
            reused = true;
            headerPattern = desiredHeader;
        } else if (options.allowInPageSwitch) {
            try {
                headerPattern = await selectConversationOnChatPage(page, target, options.anchors);
                reused = true;
            } catch (err) {
                if (err?.code === 'RISK_CONTROL' || err?.code === 'NEED_LOGIN') throw err;
                headerPattern = options.preferChatOnly
                    ? await openPinnedGroupOnChat(page, route, options.anchors, target)
                    : await verifyTarget(page, route, target, options.anchors);
            }
        } else {
            headerPattern = options.preferChatOnly
                ? await openPinnedGroupOnChat(page, route, options.anchors, target)
                : await verifyTarget(page, route, target, options.anchors);
        }
    } else {
        headerPattern = options.preferChatOnly
            ? await openPinnedGroupOnChat(page, route, options.anchors, target)
            : await verifyTarget(page, route, target, options.anchors);
    }
    return { target, headerPattern, reused, prechecked: null };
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

async function waitForConfirmReady(page, confirm, timeoutMs, signal) {
    const ready = await pollUntil(
        page,
        async () => {
            if (await confirm.count() !== 1) return false;
            return confirm.first().evaluate(el => {
                const txt = String(el.innerText ?? '').trim();
                if (txt !== '发送（1）') return false;
                if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
                if (el.classList.contains('semi-button-disabled') || el.classList.contains('semi-button-loading')) {
                    return false;
                }
                const style = window.getComputedStyle(el);
                return style.pointerEvents !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
            });
        },
        timeoutMs,
        signal,
        40,
    );
    if (!ready) return false;
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))).catch(() => {});
    return true;
}

async function waitForModalClosed(page, confirm, timeoutMs, signal) {
    return pollUntil(
        page,
        async () => (await confirm.count()) === 0,
        timeoutMs,
        signal,
        50,
    );
}

async function collectImageModalDiag(page) {
    try {
        return await page.evaluate(() => {
            const btns = [...document.querySelectorAll('.semi-modal-content button.MsgInputSendFileModalbtnSure')];
            const btn = btns[0];
            if (!btn) return { count: 0 };
            const rect = btn.getBoundingClientRect();
            const style = window.getComputedStyle(btn);
            const cx = Math.round(rect.left + rect.width / 2);
            const cy = Math.round(rect.top + rect.height / 2);
            const hit = document.elementFromPoint(cx, cy);
            return {
                count: btns.length,
                text: String(btn.innerText ?? '').trim(),
                disabled: Boolean(btn.disabled || btn.getAttribute('aria-disabled') === 'true'),
                classes: String(btn.className ?? '').slice(0, 100),
                opacity: style.opacity,
                pointerEvents: style.pointerEvents,
                rect: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
                topAtCenter: hit ? `${hit.tagName.toLowerCase()}.${String(hit.className?.baseVal ?? hit.className ?? '').trim().slice(0, 60)}` : null,
                hitInsideBtn: Boolean(hit && (btn === hit || btn.contains(hit) || hit.contains(btn))),
            };
        });
    } catch (error) {
        return { diagError: error?.message || String(error) };
    }
}

export async function submitImage(page, route, image, options = {}) {
    const { target, headerPattern, reused } = await resolveSubmissionTarget(page, route, options);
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
    if (!await waitForConfirmReady(page, confirm, 2500, options.signal)) {
        throw new Error('image_preview_not_verified');
    }
    if (!await conversationMatches(page, target.name, headerPattern)) throw new Error('conversation_changed');
    options.signal?.throwIfAborted();
    options.beforeClick?.(file);
    const submittedAt = Date.now();

    let usedFallback = null;
    await confirm.click({ timeout: 3000 }).catch(() => {});
    let closed = await waitForModalClosed(page, confirm, 900, options.signal);

    if (!closed) {
        if (!await conversationMatches(page, target.name, headerPattern)) {
            throw new Error('conversation_changed');
        }
        usedFallback = 'js-pointer';
        await dispatchPointerClick(confirm, true).catch(() => {});
        closed = await waitForModalClosed(page, confirm, 800, options.signal);
    }
    if (!closed) {
        if (!await conversationMatches(page, target.name, headerPattern)) {
            throw new Error('conversation_changed');
        }
        usedFallback = 'force-click';
        await confirm.click({ force: true, timeout: 3000 }).catch(() => {});
        closed = await waitForModalClosed(page, confirm, 800, options.signal);
    }
    if (!closed) {
        if (!await conversationMatches(page, target.name, headerPattern)) {
            throw new Error('conversation_changed');
        }
        usedFallback = 'enter';
        await confirm.focus({ timeout: 1500 }).catch(() => {});
        await page.keyboard.press('Enter').catch(() => {});
        closed = await waitForModalClosed(page, confirm, 700, options.signal);
    }
    if (!closed) {
        const modalDiag = await collectImageModalDiag(page);
        const screenshot = await captureBlockerScreenshot(page, 'last-image-submit-fail.png');
        await detectPageBlocker(page);
        console.warn('[douyin-web] Image confirm modal did not close after submit:', {
            reused, usedFallback, pngBytes: file.buffer.length, screenshot, modalDiag,
        });
        const error = new Error('image_submit_not_cleared');
        error.modalStillOpen = true;
        error.submittedAt = submittedAt;
        throw error;
    }

    options.onSubmitDiag?.({
        reused,
        usedFallback,
        modalClosed: true,
        pngBytes: file.buffer.length,
        kind: target.kind,
    });
    return submittedAt;
}

async function collectSubmitFailureDiag(page) {
    try {
        return await page.evaluate((editorSel) => {
            const isVisible = el => {
                if (!el || el.closest?.('[hidden]')) return false;
                if (el.getClientRects().length === 0) return false;
                const style = window.getComputedStyle(el);
                return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
            };
            const active = document.activeElement;
            const editors = [...document.querySelectorAll(editorSel)].filter(isVisible);
            const activeIsEditor = Boolean(active && editors.some(ed => ed === active || ed.contains(active)));
            const btns = [...document.querySelectorAll('svg.e2e-send-msg-btn')].filter(isVisible);
            let sendBtn = { count: btns.length };
            if (btns[0]) {
                const btn = btns[0];
                const rect = btn.getBoundingClientRect();
                const style = window.getComputedStyle(btn);
                const parentStyle = btn.parentElement ? window.getComputedStyle(btn.parentElement) : null;
                const cx = Math.round(rect.left + rect.width / 2);
                const cy = Math.round(rect.top + rect.height / 2);
                const hit = document.elementFromPoint(cx, cy);
                const hitDesc = hit
                    ? `${hit.tagName.toLowerCase()}.${String(hit.className?.baseVal ?? hit.className ?? '').trim().slice(0, 60)}`
                    : null;
                sendBtn = {
                    count: btns.length,
                    rect: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
                    opacity: style.opacity,
                    pointerEvents: style.pointerEvents,
                    parentPointerEvents: parentStyle?.pointerEvents ?? null,
                    parentClasses: String(btn.parentElement?.className ?? '').trim().slice(0, 80),
                    topAtCenter: hitDesc,
                    hitInsideBtn: Boolean(hit && (btn === hit || btn.contains(hit) || hit.contains(btn))),
                };
            }
            const overlays = [...document.querySelectorAll(
                '.semi-modal-content, .semi-popover-content, .semi-portal [role="dialog"], [role="listbox"], [class*="mention"], [class*="Mention"], [class*="login"], [class*="Login"]',
            )].filter(isVisible).slice(0, 5).map(el => ({
                tag: el.tagName.toLowerCase(),
                cls: String(el.className?.baseVal ?? el.className ?? '').trim().slice(0, 80),
                textLen: String(el.innerText ?? '').trim().length,
            }));
            return {
                url: location.href,
                activeTag: active?.tagName?.toLowerCase() ?? null,
                activeIsEditor,
                editorCount: editors.length,
                sendBtn,
                overlays,
            };
        }, editorSelector);
    } catch (error) {
        return { diagError: error?.message || String(error) };
    }
}

async function captureSubmitFailureScreenshot(page) {
    try {
        await mkdir(browserState, { recursive: true, mode: 0o700 });
        const png = join(browserState, 'last-submit-fail.png');
        const buf = await page.screenshot({ timeout: 3000 });
        await writeFile(png, buf, { mode: 0o600 });
        await chmod(png, 0o600);
        return png;
    } catch {
        return null;
    }
}

export async function submitText(page, route, text, options = {}) {
    const expected = normalizeText(text);
    const { target, headerPattern, reused, prechecked } = await resolveSubmissionTarget(page, route, options);
    const editor = page.locator(editorSelector).filter({ visible: true });
    const button = page.locator('svg.e2e-send-msg-btn').filter({ visible: true });

    let alreadyFocused = false;
    if (prechecked?.ok) {
        alreadyFocused = Boolean(prechecked.focused);
    } else {
        const pre = await prepareAndFocusEditorInPage(page, target, headerPattern);
        if (pre.reason === 'RISK_CONTROL' || pre.reason === 'NEED_LOGIN') {
            const err = new Error(pre.reason);
            err.code = pre.reason;
            throw err;
        }
        if (pre.reason === 'editor_has_draft') {
            throw new Error('editor_has_draft');
        }
        if (!pre.ok) {
            if (await readEditorText(editor)) throw new Error('editor_has_draft');
        } else {
            alreadyFocused = Boolean(pre.focused);
        }
    }

    let inserted = false;
    let insertMethod = 'insertText';
    for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0 || !alreadyFocused) {
            await focusEditor(editor);
        }
        if (attempt === 0) {
            await page.keyboard.insertText(text);
        } else {
            insertMethod = 'type';
            await page.keyboard.type(text, { delay: 8 });
        }
        if (await waitForEditorState(page, 'equals', expected, 600)) {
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
        alreadyFocused = false;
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
    await button.click({ timeout: 3000 }).catch(() => {});

    let cleared = await waitForEditorState(page, 'empty', '', 850);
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
            cleared = await waitForEditorState(page, 'empty', '', 700);
        }
    }
    if (!cleared) {
        const remaining = await readEditorText(editor);
        if (remaining === expected) {
            if (!await conversationMatches(page, target.name, headerPattern)) {
                throw new Error('conversation_changed');
            }
            usedFallback = 'js-pointer';
            await dispatchPointerClick(button, true).catch(() => {});
            cleared = await waitForEditorState(page, 'empty', '', 700);
        }
    }
    if (!cleared && insertMethod === 'insertText') {
        const remaining = await readEditorText(editor);
        if (remaining === expected) {
            if (!await conversationMatches(page, target.name, headerPattern)) {
                throw new Error('conversation_changed');
            }
            usedFallback = 'retype';
            if (await clearEditor(page, editor)) {
                insertMethod = 'type';
                await focusEditor(editor);
                await page.keyboard.type(text, { delay: 5 });
                if (await waitForEditorState(page, 'equals', expected, 600)) {
                    if (!await conversationMatches(page, target.name, headerPattern)) {
                        throw new Error('conversation_changed');
                    }
                    await button.click({ timeout: 3000 }).catch(() => {});
                    cleared = await waitForEditorState(page, 'empty', '', 700);
                    if (!cleared && await readEditorText(editor) === expected) {
                        if (!await conversationMatches(page, target.name, headerPattern)) {
                            throw new Error('conversation_changed');
                        }
                        await focusEditor(editor);
                        await page.keyboard.press('Enter');
                        cleared = await waitForEditorState(page, 'empty', '', 600);
                    }
                    if (!cleared && await readEditorText(editor) === expected) {
                        if (!await conversationMatches(page, target.name, headerPattern)) {
                            throw new Error('conversation_changed');
                        }
                        await dispatchPointerClick(button, true).catch(() => {});
                        cleared = await waitForEditorState(page, 'empty', '', 600);
                    }
                }
            }
        }
    }
    if (!cleared) {
        const remaining = await readEditorText(editor);
        if (remaining === expected) {
            if (!await conversationMatches(page, target.name, headerPattern)) {
                throw new Error('conversation_changed');
            }
            usedFallback = 'force-click';
            await button.click({ force: true, timeout: 3000 }).catch(() => {});
            cleared = await waitForEditorState(page, 'empty', '', 700);
        }
    }
    if (!cleared) {
        const remainingText = await readEditorText(editor);
        const remainingLen = remainingText.length;
        const pageDiag = await collectSubmitFailureDiag(page);
        const screenshot = await captureSubmitFailureScreenshot(page);
        await detectPageBlocker(page);
        console.warn('[douyin-web] Editor did not clear after submit:', {
            expectedLen: expected.length, remainingLen, reused, insertMethod, usedFallback,
            screenshot, pageDiag,
        });
        const error = new Error('message_submit_not_cleared');
        error.editorUnchanged = remainingText === expected;
        error.submittedAt = submittedAt;
        throw error;
    }
    options.onSubmitDiag?.({ reused, insertMethod, usedFallback, cleared, kind: target.kind });
    return submittedAt;
}
