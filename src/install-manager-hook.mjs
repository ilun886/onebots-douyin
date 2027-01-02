import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const control = '/app/packages/onebots/lib/control';
const driver = join(control, 'gateway-driver.js');
const environment = join(control, 'gateway-driver-state.js');

function replaceOnce(source, search, replacement) {
    if (source.split(search).length !== 2) throw new Error('Unexpected OneBots gateway driver source');
    return source.replace(search, replacement);
}

const driverSource = await readFile(driver, 'utf8');
const environmentSource = await readFile(environment, 'utf8');
const withLoader = replaceOnce(
    driverSource,
    'execArgv: [],',
    'execArgv: ["--import=file:///opt/onebots-douyin/src/register.mjs"],',
);
const withAlias = replaceOnce(
    environmentSource,
    '    result.NODE_ENV = "production";',
    '    result.NODE_ENV = "production";\n' +
        '    for (const key of ["HOME", "NODE_OPTIONS", "DOUYIN_ISOLATED_ACCOUNT", "DOUYIN_DATA_ROOT", "DOUYIN_CHROMIUM", "DOUYIN_IDLE_TIMEOUT_MS", "DOUYIN_7523_COOLDOWN_MS", "DOUYIN_IMAGE_MIN_INTERVAL_MS", "DOUYIN_IMAGE_MAX_INTERVAL_MS", "DOUYIN_IMAGE_7523_COOLDOWN_MS"]) {\n' +
        '        if (process.env[key] !== undefined) result[key] = process.env[key];\n' +
        '    }',
);
await writeFile(driver, withLoader);
await writeFile(environment, withAlias);
