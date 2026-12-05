export function classifyText(message) {
    const text = message?.length === 1 && message[0]?.type === 'text'
        ? message[0].data?.text
        : undefined;
    if (typeof text !== 'string' || !text.trim() || text.length > 500 || /[\r\n]/.test(text)) {
        throw new Error('cloud_group_requires_single_text_segment');
    }
    return text;
}
