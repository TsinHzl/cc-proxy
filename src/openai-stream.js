import { decodeMessage, messageStart, normalizeUsage } from './openai-messages.js';

const MAX_FRAME = 16 * 1024 * 1024;

async function* frames(source) {
    source.setEncoding('utf8');
    const frameEnd = /\r?\n\r?\n/g;
    let buffer = '';
    for await (const chunk of source) {
        // 分隔符最长 4 字符，只需回看旧 buffer 末尾 3 字符；
        // 否则跨 chunk 的长帧会在每个 chunk 到达时从头重扫（O(n²)）。
        const scanStart = Math.max(0, buffer.length - 3);
        buffer += chunk;
        let end;
        frameEnd.lastIndex = scanStart;
        while ((end = frameEnd.exec(buffer))) {
            if (end.index > MAX_FRAME) throw new Error('Large SSE frame');
            const lines = buffer.slice(0, end.index).split(/\r?\n/);
            buffer = buffer.slice(end.index + end[0].length);
            frameEnd.lastIndex = 0;
            const data = lines.filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trimStart()).join('\n');
            if (!data) continue;
            if (data === '[DONE]') { yield null; return; }
            const event = JSON.parse(data);
            if (!event || event.error || event.type === 'error') throw new Error('Upstream SSE error');
            yield event;
        }
        if (buffer.length > MAX_FRAME) throw new Error('Large SSE frame');
    }
}

async function* chatParts(source, state) {
    const calls = new Map();
    let reason;
    let size = 0;
    for await (const chunk of frames(source)) {
        if (chunk === null) {
            if (!reason) break;
            const tool_calls = [...calls].sort(([a], [b]) => a - b).map(([, call]) => call);
            const message = { content: state.text, tool_calls };
            state.raw = { choices: [{ message, finish_reason: reason }], usage: state.usage };
            return;
        }
        if (chunk.model) state.model = chunk.model;
        if (chunk.usage) state.usage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta ?? {};
        const value = delta.content ?? delta.refusal;
        if (value) yield value;
        for (const part of delta.tool_calls ?? []) {
            if (!Number.isSafeInteger(part.index) || part.index < 0) throw new Error('Invalid tool index');
            const call = calls.get(part.index) ?? { function: { name: '', arguments: '' } };
            if (part.id && call.id && call.id !== part.id) throw new Error('Conflicting call ID');
            if (part.id) call.id = part.id;
            const name = part.function?.name ?? '';
            const args = part.function?.arguments ?? '';
            size += name.length + args.length;
            if (size > MAX_FRAME) throw new Error('Large tool call');
            call.function.name += name;
            call.function.arguments += args;
            calls.set(part.index, call);
        }
        if (choice.finish_reason) reason = choice.finish_reason;
    }
    throw new Error('Incomplete chat stream');
}

async function* responseParts(source, state) {
    const items = new Map();
    for await (const event of frames(source)) {
        if (!event) break;
        if (event.type === 'response.failed') {
            const code = event.response?.error?.code;
            throw new Error('Upstream response failed: '
                + (typeof code === 'string' && code ? code : 'unknown'));
        }
        const index = event.output_index;
        if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
            yield event.delta;
        } else if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
            items.set(index, event.item);
        } else if (event.type === 'response.function_call_arguments.delta') {
            const item = items.get(index);
            if (!item || item.type !== 'function_call') throw new Error('Missing call');
            item.arguments = (item.arguments ?? '') + event.delta;
            if (item.arguments.length > MAX_FRAME) throw new Error('Large tool call');
        } else if (event.type === 'response.function_call_arguments.done') {
            const item = items.get(index);
            if (item) item.arguments = event.arguments;
        } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
            const raw = event.response;
            state.model = raw.model || state.model;
            const output = raw.output?.length ? raw.output
                : [...items].sort(([a], [b]) => a - b).map(([, item]) => item);
            state.raw = { ...raw, output };
            return;
        }
    }
    throw new Error('Incomplete response stream');
}

function* toolEvents(content, index) {
    for (const block of content) {
        if (block.type !== 'tool_use') continue;
        yield { type: 'content_block_start', index, content_block: { ...block, input: {} } };
        yield { type: 'content_block_delta', index,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } };
        yield { type: 'content_block_stop', index };
        index += 1;
    }
}

export async function* openaiEvents(source, state, requestModel) {
    yield { type: 'message_start', message: messageStart(requestModel) };
    const parts = state.protocol === 'chat' ? chatParts(source, state) : responseParts(source, state);
    state.text = '';
    for await (const value of parts) {
        if (typeof value !== 'string') throw new Error('Malformed text');
        if (!value) continue;
        if (!state.text) yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
        state.text += value;
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } };
    }
    const msg = decodeMessage(state.raw, state.protocol, requestModel);
    const text = msg.content.filter((x) => x.type === 'text').map((x) => x.text).join('');
    if (text && !state.text) {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
    }
    const hasText = !!(text || state.text);
    if (hasText) yield { type: 'content_block_stop', index: 0 };
    yield* toolEvents(msg.content, hasText ? 1 : 0);
    state.actualUsage = normalizeUsage(state.raw.usage);
    yield { type: 'message_delta', delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: msg.usage };
    yield { type: 'message_stop' };
}
