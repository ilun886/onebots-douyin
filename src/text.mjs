export function normalizeText(value) {
    return value.replace(/\u00A0/g, ' ').replace(/[\r\n]+/g, ' ').trim();
}

export function classifyText(message) {
    const raw = Array.isArray(message) && message.length === 1 && message[0]?.type === 'text'
        ? message[0].data?.text
        : undefined;
    if (typeof raw !== 'string') {
        throw new Error('cloud_group_requires_single_text_segment');
    }
    const text = normalizeText(raw);
    if (!text || text.length > 500) {
        throw new Error('cloud_group_requires_single_text_segment');
    }
    return text;
}
