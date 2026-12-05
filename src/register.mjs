import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { patchAdapter } from './adapter-patch.mjs';

const routeUrl = new URL('./route.mjs', import.meta.url).href;
const target = /\/node_modules\/@onebots\/adapter-douyin\/lib\/(account|adapter)\.js$/;

registerHooks({
    load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);
        if (!url.startsWith('file:') || !target.test(url)) return loaded;
        const packageJson = new URL('../package.json', url);
        const { version } = JSON.parse(readFileSync(packageJson, 'utf8'));
        const source = Buffer.isBuffer(loaded.source) || ArrayBuffer.isView(loaded.source)
            ? Buffer.from(loaded.source).toString('utf8')
            : loaded.source;
        if (typeof source !== 'string') throw new Error('Douyin adapter source unavailable');
        return {
            ...loaded,
            source: patchAdapter(basename(fileURLToPath(url)), source, version, routeUrl),
        };
    },
});
