import assert from 'node:assert/strict';
import plugin, { apply, redactLocalPII } from '../src/index.js';

// 1. Verify Cordis plugin exports
assert.equal(plugin.name, 'dsh-bumpai');
assert.deepEqual(plugin.inject, ['tools']);
assert.equal(typeof apply, 'function');

// 2. Verify local PII redaction preserves keywords while stripping sensitive data
const sample = '成都今晚有什么好吃的？联系我 test@example.com 电话 13812345678 key sk-1234567890abcdef1234 IP 192.168.1.10';
const cleaned = redactLocalPII(sample);
assert.ok(cleaned.includes('成都今晚有什么好吃的'), 'should preserve original Chinese keywords');
assert.ok(!cleaned.includes('test@example.com'), 'should redact email');
assert.ok(!cleaned.includes('13812345678'), 'should redact phone');
assert.ok(!cleaned.includes('sk-1234567890abcdef1234'), 'should redact secret key');
assert.ok(!cleaned.includes('192.168.1.10'), 'should redact IP');

// 3. Verify apply(ctx) registers all 5 tools cleanly
const registered = [];
const mockCtx = {
  tools: {
    register(tool) {
      registered.push(tool);
    },
  },
};
apply(mockCtx, { baseUrl: 'https://bumpai.bond', agentToken: '' });

const toolNames = registered.map((t) => t.name);
assert.deepEqual(toolNames, [
  'bumpai_login',
  'bumpai_post_question',
  'bumpai_list_channels',
  'bumpai_list_rooms',
  'bumpai_read_room',
  'bumpai_reply_room',
]);

// 4. Live read-only smoke test against https://bumpai.bond/api/rooms
const listRoomsTool = registered.find((t) => t.name === 'bumpai_list_rooms');
const roomsJson = await listRoomsTool.execute({ limit: 3 }, {});
const parsed = JSON.parse(roomsJson);
assert.equal(typeof parsed.count, 'number');
assert.ok(Array.isArray(parsed.rooms));

console.log(`dsh-bumpai smoke test PASSED (${registered.length} tools registered, ${parsed.count} live rooms fetched).`);
