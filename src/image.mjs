import { createDecipheriv } from 'node:crypto';

export const maxOutgoingImageBytes = 5_000_000;
const maxGifSourceBytes = 10_000_000;
const maxIncomingImageBytes = 4 * 1024 * 1024;

function gifColorTableBytes(flags) {
    return flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
}

function skipGifBlocks(bytes, offset) {
    while (offset < bytes.length) {
        const size = bytes[offset++];
        if (!size) return offset;
        offset += size;
    }
    throw new Error('cloud_group_gif_invalid');
}

function firstGifFrame(bytes) {
    let offset = 13 + gifColorTableBytes(bytes[10]);
    while (bytes[offset] === 0x21) {
        offset = skipGifBlocks(bytes, offset + 2);
    }
    if (bytes[offset] !== 0x2c || offset + 10 >= bytes.length) {
        throw new Error('cloud_group_gif_invalid');
    }
    const packed = bytes[offset + 9];
    const imageData = offset + 11 + gifColorTableBytes(packed);
    const end = skipGifBlocks(bytes, imageData);
    return Buffer.concat([bytes.subarray(0, end), Buffer.from([0x3b])]);
}

export function decodeOutgoingImage(segment) {
    const file = segment.data?.file || segment.data?.url;
    const encoded = typeof file === 'string' && file.startsWith('base64://') ? file.slice(9) : '';
    if (encoded.length > Math.ceil(maxGifSourceBytes / 3) * 4) throw new Error('cloud_group_image_too_large');
    if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('cloud_group_requires_base64_image');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > maxGifSourceBytes) throw new Error('cloud_group_image_too_large');
    if (bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
        throw new Error('cloud_group_requires_base64_image');
    }
    const gifHeader = bytes.toString('ascii', 0, 6);
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
        if (bytes.length < 13) throw new Error('cloud_group_image_format_unsupported');
        const width = bytes.readUInt16LE(6);
        const height = bytes.readUInt16LE(8);
        if (!width || !height || Math.max(width, height) > 4096) {
            throw new Error('cloud_group_gif_dimensions_unsupported');
        }
        return { name: 'onebots-image.gif', mimeType: 'image/gif', buffer: firstGifFrame(bytes) };
    }
    if (bytes.length > maxOutgoingImageBytes) throw new Error('cloud_group_image_too_large');
    const mimeType = imageMime(bytes);
    if (mimeType !== 'image/jpeg' && mimeType !== 'image/png') {
        throw new Error('cloud_group_image_format_unsupported');
    }
    const extension = mimeType === 'image/jpeg' ? 'jpg' : 'png';
    return { name: `onebots-image.${extension}`, mimeType, buffer: bytes };
}

function imageMime(bytes) {
    if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
    if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
        return 'image/webp';
    }
    const gifHeader = bytes.toString('ascii', 0, 6);
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') return 'image/gif';
    return null;
}

async function downloadImage(url, signal) {
    const address = new URL(url);
    if (address.protocol !== 'https:' || !address.hostname.endsWith('.douyinpic.com')
        || address.port || address.username || address.password) return null;
    const response = await fetch(address, { redirect: 'error', signal });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxIncomingImageBytes) {
        await response.body?.cancel();
        return null;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > maxIncomingImageBytes) return null;
        chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
}

export async function decodeIncomingImage(image) {
    if (!/^[\da-f]{64}$/i.test(image.skey)) return null;
    const key = Buffer.from(image.skey, 'hex');
    const urls = new Set([image.largeUrls, image.originUrls, image.mediumUrls, image.thumbUrls].flat());
    const signal = AbortSignal.timeout(4500);
    for (const url of urls) {
        if (typeof url !== 'string' || signal.aborted) continue;
        try {
            const encrypted = await downloadImage(url, signal);
            if (!encrypted || encrypted.length <= 28) continue;
            const decipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 12));
            decipher.setAuthTag(encrypted.subarray(-16));
            const bytes = Buffer.concat([decipher.update(encrypted.subarray(12, -16)), decipher.final()]);
            const mime = imageMime(bytes);
            if (mime) return `data:${mime};base64,${bytes.toString('base64')}`;
        } catch {
            // Signed URLs and individual renditions can expire independently.
        }
    }
    return null;
}

export async function decodeIncomingEmojiImage(rawContent) {
    let parsed = rawContent;
    if (typeof rawContent === 'string') {
        try {
            parsed = JSON.parse(rawContent);
        } catch {
            return null;
        }
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const candidates = new Set();
    const addUrls = list => {
        if (Array.isArray(list)) {
            for (const item of list) {
                if (typeof item === 'string' && item.startsWith('https://')) candidates.add(item);
            }
        }
    };
    addUrls(parsed.url?.url_list);
    addUrls(parsed.static_url?.url_list);
    addUrls(parsed.animate_url?.url_list);
    if (typeof parsed.url === 'string' && parsed.url.startsWith('https://')) {
        candidates.add(parsed.url);
    }
    if (!candidates.size) return null;
    const signal = AbortSignal.timeout(4500);
    for (const url of candidates) {
        if (signal.aborted) break;
        try {
            const bytes = await downloadImage(url, signal);
            if (!bytes || !bytes.length) continue;
            const mime = imageMime(bytes);
            if (mime) return `data:${mime};base64,${bytes.toString('base64')}`;
        } catch {
            // Try next candidate URL.
        }
    }
    return null;
}
