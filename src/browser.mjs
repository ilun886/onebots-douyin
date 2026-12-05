import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { browserState } from './config.mjs';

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

async function groupMatches(page, group, headerPattern) {
    const selected = page.locator(current);
    return await countHeaderMatches(page, headerPattern) === 1 && await selected.count() === 1
        && (await selected.innerText({ timeout: 2000 })).trim() === group;
}

async function matchesGroupAnchor(page, route, anchors = []) {
    const list = page.locator(messageList);
    if (await list.count() !== 1 || !await list.isVisible()) return false;
    const staticMarker = typeof route.groupMarker === 'string' ? route.groupMarker.trim() : '';
    if (staticMarker) {
        const hit = list.getByText(staticMarker, { exact: true }).filter({ visible: true });
        if (await hit.count() > 0) return true;
    }
    const candidates = [...new Set(anchors.map(v => typeof v === 'string' ? v.trim() : '').filter(Boolean))];
    if (!candidates.length) return false;
    let matched = 0;
    let matchedLong = false;
    for (const anchor of candidates) {
        const hit = list.getByText(anchor, { exact: true }).filter({ visible: true });
        if (await hit.count() > 0) {
            matched += 1;
            if (anchor.length >= 8) matchedLong = true;
            if (matched >= 2) return true;
        }
    }
    return candidates.length === 1 && matched === 1 && matchedLong;
}

export async function verifyGroup(page, route, anchors = []) {
    await page.goto(selfUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
    if (!await waitForAccount(page, route, 5000)) throw new Error('browser_account_not_verified');

    await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
    const group = route.group.trim();
    const name = escapeRegexp(group);
    const rows = page.locator(item).filter({
        has: page.locator(title).filter({ hasText: new RegExp('^\\s*' + name + '\\s*$') }),
    });
    await rows.first().waitFor({ state: 'visible', timeout: 5000 });
    if (await rows.count() !== 1) throw new Error('group_name_not_unique');
    await rows.click({ timeout: 3000 });
    const headerPattern = new RegExp('^\\s*' + name + '\\s*[（(]\\s*\\d+\\s*[）)]\\s*$');
    const verified = await pollUntil(
        page,
        async () => await groupMatches(page, group, headerPattern)
            && await matchesGroupAnchor(page, route, anchors),
        4000,
    );
    if (!verified) throw new Error('group_binding_not_verified');
    return headerPattern;
}

export async function submitText(page, route, text, options = {}) {
    const headerPattern = await verifyGroup(page, route, options.anchors);
    const editor = page.locator(editorSelector).filter({ visible: true });
    const button = page.locator('svg.e2e-send-msg-btn').filter({ visible: true });
    if ((await editor.innerText({ timeout: 2500 })).replace(/[\u200B-\u200D\uFEFF]/g, '').trim()) {
        throw new Error('editor_has_draft');
    }
    await editor.click({ timeout: 2000 });
    await page.keyboard.insertText(text);
    if (!await groupMatches(page, route.group.trim(), headerPattern)) throw new Error('conversation_changed');
    await options.beforeClick?.();
    const submittedAt = Date.now();
    await button.click({ timeout: 3000 });
    return submittedAt;
}
