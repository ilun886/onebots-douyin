import { chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { accountMatches, launchProfile, selfUrl, verifyGroup } from './browser.mjs';
import { assertBrowserAccount, browserState, readRoute, requireRoute } from './config.mjs';
import { openReceipts } from './receipt.mjs';

async function login(page, route) {
    const png = join(browserState, 'login.png');
    await rm(png, { force: true });
    try {
        if (await accountMatches(page, route)) {
            console.log('已登录指定账号。');
            return;
        }
        const loginButton = page.getByText('登录', { exact: true }).filter({ visible: true });
        if (await loginButton.count() === 1) await loginButton.click({ timeout: 3000 });
        console.log('请保持此命令运行，查看当前登录界面：' + png);
        const deadline = Date.now() + 180000;
        while (Date.now() < deadline) {
            if (await accountMatches(page, route)) {
                console.log('已登录指定账号。');
                return;
            }
            await page.screenshot({ path: png, timeout: 5000 });
            await chmod(png, 0o600);
            await sleep(2500);
        }
        throw new Error('登录超时，请从抖音登录界面重新开始');
    } finally {
        await rm(png, { force: true });
    }
}

async function main(command) {
    if (command === 'smoke') {
        const browser = await launchProfile();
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
    const browser = await launchProfile();
    try {
        const page = browser.pages()[0] ?? await browser.newPage();
        if (command === 'check-group') {
            const route = requireRoute(settings);
            const receipts = openReceipts(route);
            receipts.close();
            await verifyGroup(page, route);
            console.log('指定账号、群绑定和回执数据库检查通过。');
            return;
        }
        await page.goto(selfUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        if (command === 'login') {
            await login(page, settings);
        } else if (await accountMatches(page, settings)) {
            console.log('已登录指定账号。');
        } else {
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
    console.error('网页发送器检查失败：' + error.name + ' ' + error.message.split('\n')[0]);
    process.exitCode = 1;
}
