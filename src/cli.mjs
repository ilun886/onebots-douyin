import { chmod, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { accountMatches, launchProfile, selfUrl, verifyGroup, waitForAccount } from './browser.mjs';
import { assertBrowserAccount, browserState, readRoute, requireRoute } from './config.mjs';
import { openReceipts } from './receipt.mjs';

const shutdown = new AbortController();
let exitSignal = null;
for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
        const code = sig === 'SIGINT' ? 130 : 143;
        if (exitSignal) process.exit(code);
        exitSignal = sig;
        process.exitCode = code;
        shutdown.abort();
    });
}

async function writeLoginScreenshot(page, png, tmpPng) {
    const buffer = await page.screenshot({ timeout: 5000 });
    await writeFile(tmpPng, buffer, { mode: 0o600 });
    await chmod(tmpPng, 0o600);
    await rename(tmpPng, png);
}

async function login(page, route) {
    const png = join(browserState, 'login.png');
    const tmpPng = join(browserState, 'login.tmp.png');
    await rm(tmpPng, { force: true });
    await rm(png, { force: true });
    try {
        if (await waitForAccount(page, route, 4000, shutdown.signal)) {
            console.log('已登录指定账号。');
            return;
        }
        if (shutdown.signal.aborted) return;
        let clickedLogin = false;
        console.log('请保持此命令运行，查看当前登录界面：' + png);
        const deadline = Date.now() + 180000;
        while (Date.now() < deadline && !shutdown.signal.aborted) {
            try {
                if (await accountMatches(page, route)) {
                    console.log('已登录指定账号。');
                    return;
                }
                if (!clickedLogin) {
                    const loginButton = page.getByText('登录', { exact: true }).filter({ visible: true });
                    if (await loginButton.count() === 1) {
                        await loginButton.click({ timeout: 3000 });
                        clickedLogin = true;
                    }
                }
                await writeLoginScreenshot(page, png, tmpPng);
            } catch (error) {
                if (page.isClosed() || shutdown.signal.aborted) throw error;
            }
            try {
                await sleep(2500, undefined, { signal: shutdown.signal });
            } catch (error) {
                if (shutdown.signal.aborted) return;
                throw error;
            }
        }
        if (shutdown.signal.aborted) return;
        throw new Error('登录超时，请从抖音登录界面重新开始');
    } finally {
        await rm(tmpPng, { force: true });
        await rm(png, { force: true });
    }
}

async function main(command) {
    if (command === 'smoke') {
        const blockResources = command !== 'login';
    const browser = await launchProfile({ blockResources });
        try {
            const page = browser.pages()[0] ?? await browser.newPage();
            await page.setContent('<title>Chromium OK</title>');
            console.log(await page.title());
        } finally {
            await browser.close();
        }
        return;
    }
    if (!['login', 'status', 'check-group'].includes(command)) {
        console.log('用法：douyin-web login | status | check-group');
        process.exitCode = 2;
        return;
    }
    const settings = await readRoute();
    assertBrowserAccount(settings);
    const blockResources = command !== 'login';
    const browser = await launchProfile({ blockResources });
    try {
        const page = browser.pages()[0] ?? await browser.newPage();
        if (command === 'check-group') {
            const route = requireRoute(settings);
            const receipts = openReceipts(route);
            let anchors;
            try {
                anchors = receipts.recentAnchors();
            } finally {
                receipts.close();
            }
            await verifyGroup(page, route, anchors);
            console.log('指定账号、群绑定和回执数据库检查通过。');
            return;
        }
        await page.goto(selfUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        if (command === 'login') {
            await login(page, settings);
        } else if (await waitForAccount(page, settings, 5000, shutdown.signal)) {
            console.log('已登录指定账号。');
        } else if (!shutdown.signal.aborted) {
            console.log('未检测到指定账号，请检查登录。');
            process.exitCode = 1;
        }
    } finally {
        await browser.close();
    }
}

try {
    await main(process.argv[2]);
} catch (error) {
    if (!shutdown.signal.aborted) {
        const name = error?.name || 'Error';
        const message = String(error?.message ?? error).split('\n')[0];
        console.error('网页发送器检查失败：' + name + ' ' + message);
        process.exitCode = 1;
    }
}
