import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { browserState } from './config.mjs';

export const selfUrl = 'https://www.douyin.com/user/self';
const chatUrl = 'https://www.douyin.com/chat';
const item = '[data-e2e="conversation-item"]';
const title = '.conversationConversationItemtitle';
const current = '.conversationConversationItemcurConversation ' + title;
const messageList = '.messageMessageListlist';
const editorSelector = '[data-e2e="msg-input"] [data-slate-editor="true"], ' +
    '[data-slate-editor="true"][contenteditable="true"], ' +
    '[contenteditable="true"][data-placeholder="发送消息"]';

function escapeRegexp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
    if (await heading.count() !== 1 || !await heading.isVisible()) return false;
    const id = new RegExp('抖音号\\s*[：:]\\s*' + escapeRegexp(route.publicId) + '(?![A-Za-z0-9._-])');
    return id.test(await page.locator('body').innerText({ timeout: 2500 }));
}

async function groupMatches(page, group, header) {
    const selected = page.locator(current);
    return await header.count() === 1 && await selected.count() === 1
        && (await selected.innerText({ timeout: 2000 })).trim() === group;
}

export async function verifyGroup(page, route) {
    await page.goto(selfUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
    await page.getByRole('heading', { name: route.accountName, exact: true })
        .waitFor({ state: 'visible', timeout: 4000 });
    if (!await accountMatches(page, route)) throw new Error('browser_account_not_verified');

    await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
    const name = escapeRegexp(route.group);
    const rows = page.locator(item).filter({
        has: page.locator(title).filter({ hasText: new RegExp('^\\s*' + name + '\\s*$') }),
    });
    await rows.first().waitFor({ state: 'visible', timeout: 5000 });
    if (await rows.count() !== 1) throw new Error('group_name_not_unique');
    await rows.click({ timeout: 3000 });
    const header = page.getByText(new RegExp('^\\s*' + name + '\\s*[（(]\\s*\\d+\\s*[）)]\\s*$'))
        .filter({ visible: true });
    await header.waitFor({ state: 'visible', timeout: 4000 });
    const marker = page.locator(messageList).getByText(route.groupMarker, { exact: true });
    if (!await groupMatches(page, route.group, header) || !await marker.count()) {
        throw new Error('group_binding_not_verified');
    }
    return header;
}

export async function submitText(page, route, text) {
    const header = await verifyGroup(page, route);
    const editor = page.locator(editorSelector).filter({ visible: true });
    const button = page.locator('svg.e2e-send-msg-btn').filter({ visible: true });
    if ((await editor.innerText({ timeout: 2500 })).replace(/[\u200B-\u200D\uFEFF]/g, '').trim()) {
        throw new Error('editor_has_draft');
    }
    await editor.click({ timeout: 2000 });
    await page.keyboard.insertText(text);
    if (!await groupMatches(page, route.group, header)) throw new Error('conversation_changed');
    const submittedAt = Date.now();
    await button.click({ timeout: 3000 });
    return submittedAt;
}
