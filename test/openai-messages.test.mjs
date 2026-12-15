import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeRequest, decodeMessage } from '../src/openai-messages.js';

const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } };
const body = {
    model: 'client', system: [{ type: 'text', text: 'rules' }], max_tokens: 90,
    tools: [{ name: 'read', input_schema: { type: 'object' } }],
    tool_choice: { type: 'any', disable_parallel_tool_use: true },
    messages: [
        { role: 'user', content: [{ type: 'text', text: 'look' }, image] },
        { role: 'assistant', content: [
            { type: 'thinking', thinking: 'private', signature: 'opaque' },
            { type: 'tool_use', id: 'a', name: 'read', input: { n: 1 } },
            { type: 'tool_use', id: 'b', name: 'read', input: {} }
        ] },
        { role: 'user', content: [
            { type: 'tool_result', tool_use_id: 'a', content: [image] },
            { type: 'tool_result', tool_use_id: 'b', content: 'failed', is_error: true },
            { type: 'text', text: 'continue' }
        ] }
    ]
};

test('Chat: tool replies stay contiguous before annotated image and user text', () => {
    const out = encodeRequest(body, { protocol: 'chat', model: 'actual' });
    assert.equal(out.model, 'actual');
    assert.equal(out.max_completion_tokens, 90);
    assert.equal(out.tool_choice, 'required');
    assert.equal(out.parallel_tool_calls, false);
    assert.equal(out.tools[0].function.name, 'read');
    assert.deepEqual(out.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'user']);
    assert.equal(out.messages[1].content[1].image_url.url, 'data:image/png;base64,YQ==');
    assert.equal(out.messages[2].tool_calls[0].function.arguments, '{"n":1}');
    assert.deepEqual(out.messages.slice(3, 5).map((m) => m.tool_call_id), ['a', 'b']);
    assert.match(out.messages[4].content, /error.*failed/i);
    assert.match(out.messages[5].content[0].text, /tool.*a/i);
    assert.equal(out.messages[5].content[1].type, 'image_url');
    assert.equal(out.messages[5].content[2].text, 'continue');
    assert.ok(!JSON.stringify(out).includes('private'));
});

test('Responses: function_call_output keeps image and call_id; no remote session', () => {
    const out = encodeRequest(body, { protocol: 'responses', model: 'actual' });
    assert.equal(out.store, false);
    assert.equal(out.instructions, 'rules');
    assert.equal(out.max_output_tokens, 90);
    assert.equal(out.tools[0].name, 'read');
    assert.equal(out.input[1].type, 'function_call');
    assert.equal(out.input[1].call_id, 'a');
    assert.equal(out.input[3].type, 'function_call_output');
    assert.equal(out.input[3].call_id, 'a');
    assert.equal(out.input[3].output[0].image_url, 'data:image/png;base64,YQ==');
    assert.equal(out.input.at(-1).content[0].text, 'continue');
});

test('unsupported blocks, unsupported tools and broken arguments are not silently dropped', () => {
    const adapter = { protocol: 'chat', model: 'actual' };
    for (const extra of [
        { messages: [{ role: 'user', content: [{ type: 'document' }] }] },
        { tools: [{ type: 'web_search', name: 'search' }] },
        { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'file' } }] }] }
    ]) assert.throws(() => encodeRequest({ ...body, ...extra }, adapter));
    assert.throws(() => decodeMessage({ choices: [{ finish_reason: 'tool_calls',
        message: { tool_calls: [{ id: 'a', function: { name: 'read', arguments: '{' } }] } }]
    }, 'chat', 'client'));
});

test('JSON: both protocols restore tool IDs, visible model and non-overlapping cache counts', () => {
    const fn = { name: 'read', arguments: '{"n":1}' };
    const chat = { id: 'c', model: 'real', choices: [{ finish_reason: 'tool_calls',
        message: { content: 'hello', tool_calls: [{ id: 'a', function: fn }] } }],
        usage: { prompt_tokens: 20, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 6 } } };
    const responses = { id: 'r', status: 'completed', output: [
        { type: 'message', content: [{ type: 'output_text', text: 'hello' }] },
        { type: 'function_call', id: 'internal', call_id: 'a', ...fn }
    ], usage: { input_tokens: 20, output_tokens: 9, input_tokens_details: { cached_tokens: 6 } } };
    for (const [raw, protocol] of [[chat, 'chat'], [responses, 'responses']]) {
        const msg = decodeMessage(raw, protocol, 'client');
        assert.equal(msg.model, 'client');
        assert.equal(msg.stop_reason, 'tool_use');
        assert.deepEqual(msg.content, [{ type: 'text', text: 'hello' },
            { type: 'tool_use', name: 'read', id: 'a', input: { n: 1 } }]);
        assert.deepEqual(msg.usage, { input_tokens: 14, output_tokens: 9, cache_read_input_tokens: 6 });
    }
});

test('image URL: only http(s) without credentials is forwarded', () => {
    const imageUrlOf = (source) => encodeRequest({
        ...body,
        messages: [{ role: 'user', content: [{ type: 'image', source }] }]
    }, { protocol: 'chat', model: 'actual' }).messages[1].content[0].image_url.url;
    assert.equal(imageUrlOf({ type: 'url', url: 'https://img.test/a.png' }), 'https://img.test/a.png');
    for (const bad of ['ftp://img.test/a.png', 'https://user:pw@img.test/a.png', 'javascript:alert(1)']) {
        assert.throws(() => imageUrlOf({ type: 'url', url: bad }));
    }
});
