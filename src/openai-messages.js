import { randomUUID } from 'node:crypto';

function requireValue(ok) {
    if (!ok) throw new Error('Unsupported or malformed message');
}

function blocks(content) {
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    requireValue(Array.isArray(content));
    return content;
}

function text(block) {
    requireValue(block.type === 'text' && typeof block.text === 'string');
    return block.text;
}

function imageUrl(source) {
    if (source?.type === 'url') {
        const url = new URL(source.url);
        requireValue(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password);
        return url.href;
    }
    requireValue(source?.type === 'base64' && /^image\/(png|jpeg|gif|webp)$/.test(source.media_type)
        && typeof source.data === 'string' && /^[a-zA-Z0-9+/]+={0,2}$/.test(source.data));
    return `data:${source.media_type};base64,${source.data}`;
}

function userPart(block, chat) {
    if (block.type !== 'image') return { type: chat ? 'text' : 'input_text', text: text(block) };
    const url = imageUrl(block.source);
    return chat ? { type: 'image_url', image_url: { url } }
        : { type: 'input_image', image_url: url, detail: 'auto' };
}

function userMessages(content, chat) {
    const output = [];
    const parts = [];
    for (const block of blocks(content)) {
        if (block.type !== 'tool_result') {
            parts.push(userPart(block, chat));
            continue;
        }
        const id = block.tool_use_id;
        requireValue(typeof id === 'string' && id);
        const result = blocks(block.content ?? '').map((part) => userPart(part, chat));
        if (block.is_error) result.unshift({ type: chat ? 'text' : 'input_text', text: 'Tool error: ' });
        if (!chat) {
            output.push({ type: 'function_call_output', call_id: id, output: result });
            continue;
        }
        const images = result.filter((part) => part.type === 'image_url');
        if (images.length) parts.push({ type: 'text', text: `Images from tool ${id}:` }, ...images);
        output.push({ role: 'tool', tool_call_id: id,
            content: result.filter((part) => part.type === 'text').map((part) => part.text).join('') });
    }
    if (parts.length) output.push({ role: 'user', content: parts });
    return output;
}

function assistantMessages(content, chat) {
    const texts = [];
    const calls = [];
    for (const block of blocks(content)) {
        if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
        if (block.type !== 'tool_use') {
            texts.push(text(block));
            continue;
        }
        requireValue(block.id && block.name && block.input && typeof block.input === 'object'
            && !Array.isArray(block.input));
        const fn = { name: block.name, arguments: JSON.stringify(block.input) };
        calls.push(chat ? { type: 'function', id: block.id, function: fn }
            : { type: 'function_call', call_id: block.id, ...fn });
    }
    const message = { role: 'assistant', content: texts.join('') };
    if (!chat) return texts.length ? [message, ...calls] : calls;
    if (calls.length) return [{ ...message, content: message.content || null, tool_calls: calls }];
    return texts.length ? [message] : [];
}

function toolsFor(body, chat) {
    if (!body.tools?.length) return {};
    const tools = body.tools.map((tool) => {
        requireValue((!tool.type || tool.type === 'custom') && tool.name && tool.input_schema);
        const fn = { name: tool.name, description: tool.description, parameters: tool.input_schema };
        return chat ? { type: 'function', function: fn } : { type: 'function', ...fn, strict: false };
    });
    const choice = body.tool_choice;
    const options = { tools };
    if (!choice) return options;
    if (choice.type === 'tool') {
        requireValue(choice.name);
        options.tool_choice = chat ? { type: 'function', function: { name: choice.name } }
            : { type: 'function', name: choice.name };
    } else {
        requireValue(['auto', 'any', 'none'].includes(choice.type));
        options.tool_choice = choice.type === 'any' ? 'required' : choice.type;
    }
    if (choice.disable_parallel_tool_use === true) options.parallel_tool_calls = false;
    return options;
}

export function encodeRequest(body, { protocol, model }) {
    const chat = protocol === 'chat';
    const system = blocks(body.system ?? '').map(text).join('\n');
    const messages = body.messages.flatMap(({ role, content }) => {
        requireValue(role === 'assistant' || role === 'user');
        return role === 'assistant' ? assistantMessages(content, chat) : userMessages(content, chat);
    });
    requireValue(messages.length && !body.output_config?.format);
    const out = { model, stream: body.stream === true, ...toolsFor(body, chat) };
    if (body.temperature !== undefined) out.temperature = body.temperature;
    if (body.top_p !== undefined) out.top_p = body.top_p;
    if (body.stop_sequences?.length) {
        requireValue(chat);
        out.stop = body.stop_sequences;
    }
    if (!chat) return { ...out, input: messages, store: false,
        instructions: system || undefined, max_output_tokens: body.max_tokens };
    if (system) messages.unshift({ role: 'system', content: system });
    if (out.stream) out.stream_options = { include_usage: true };
    return { ...out, messages, max_completion_tokens: body.max_tokens };
}

export function normalizeUsage(usage) {
    const input = usage?.prompt_tokens ?? usage?.input_tokens;
    const output = usage?.completion_tokens ?? usage?.output_tokens;
    if (![input, output].every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
    const details = usage.prompt_tokens_details ?? usage.input_tokens_details;
    const cached = details?.cached_tokens ?? 0;
    const read = Number.isSafeInteger(cached) && cached >= 0 && cached <= input ? cached : 0;
    return { input_tokens: input - read, output_tokens: output, cache_read_input_tokens: read };
}

export function toolBlock(id, fn) {
    requireValue(typeof id === 'string' && id && typeof fn?.name === 'string' && fn.name);
    const input = JSON.parse(fn.arguments);
    requireValue(input && typeof input === 'object' && !Array.isArray(input));
    return { type: 'tool_use', id, name: fn.name, input };
}

function responseBlocks(output) {
    return output.flatMap((item) => {
        if (item.type === 'reasoning') return [];
        if (item.type === 'function_call') return [toolBlock(item.call_id, item)];
        requireValue(item.type === 'message');
        return item.content.map((part) => {
            requireValue(part.type === 'output_text' || part.type === 'refusal');
            return { type: 'text', text: part.text ?? part.refusal };
        });
    });
}

export function messageStart(model) {
    return { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } };
}

export function decodeMessage(raw, protocol, model) {
    requireValue(!raw.error);
    let content;
    let truncated;
    if (protocol === 'chat') {
        const { message, finish_reason: reason } = raw.choices[0];
        requireValue(['stop', 'tool_calls', 'length', 'content_filter'].includes(reason));
        truncated = reason === 'length';
        const value = message.content ?? message.refusal;
        content = value ? [{ type: 'text', text: value }] : [];
        if (!truncated && reason !== 'content_filter') {
            for (const call of message.tool_calls ?? []) content.push(toolBlock(call.id, call.function));
        }
        requireValue(reason !== 'tool_calls' || message.tool_calls?.length);
    } else {
        truncated = raw.status === 'incomplete' && raw.incomplete_details?.reason === 'max_output_tokens';
        requireValue(raw.status === 'completed' || truncated);
        content = responseBlocks(truncated ? raw.output.filter((x) => x.type !== 'function_call') : raw.output);
    }
    const calls = content.filter((part) => part.type === 'tool_use');
    requireValue((truncated || content.length) && new Set(calls.map((c) => c.id)).size === calls.length);
    requireValue(content.every((part) => part.type === 'tool_use' || typeof part.text === 'string'));
    const message = messageStart(model);
    return { ...message, content, usage: normalizeUsage(raw.usage) ?? message.usage,
        stop_reason: truncated ? 'max_tokens' : calls.length ? 'tool_use' : 'end_turn' };
}
