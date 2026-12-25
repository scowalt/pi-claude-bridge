import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getSessionPath, deleteSession } from 'cc-session-io';
import activate, { __test } from '../src/index.js';

let provider;
activate({ on() {}, registerProvider(_, config) { provider = config; } });
const model = provider.models.find(m => m.id === 'claude-haiku-5-5');
assert.ok(model);
const sessionId = randomUUID();
const user = content => ({ role: 'user', content, timestamp: Date.now() });
const ask = (messages, options = {}) => provider.streamSimple(model, { messages }, { sessionId, ...options }).result();
const fork = { headers: { 'x-claude-bridge-fork': '1' }, cacheRetention: 'none' };
const marker = randomUUID();
const seed = user(`Remember this project code: ${marker}. Reply only OK.\n${'Background information for cache verification. '.repeat(1000)}`);
const instruction = user('For the summary, return only the project code from the first turn. The summary-only word is marigold.');
try {
	const missing = await ask([instruction], fork);
	assert.equal(missing.stopReason, 'error');
	assert.match(missing.errorMessage, /fork/);
	const reply = await ask([seed]);
	assert.equal(reply.stopReason, 'stop', reply.errorMessage);
	const state = __test.getSharedSession(sessionId);
	const path = getSessionPath(state.ccSessionId, state.cwd, process.env.CLAUDE_CONFIG_DIR);
	const history = [seed, reply];
	const stale = await ask([user('Different history'), reply, instruction], fork);
	assert.equal(stale.stopReason, 'error');
	const before = readFileSync(path);
	const summary = await ask([...history, instruction], fork);
	assert.equal(summary.stopReason, 'stop', summary.errorMessage);
	assert.ok(summary.content.some(block => block.text?.includes(marker)));
	assert.equal(__test.getSharedSession(sessionId), state);
	assert.ok(before.equals(readFileSync(path)));
	console.log('Summary cache read:', summary.usage.cacheRead);
	const next = await ask([...history, user('What was the summary-only word? Reply NONE if never given.')]);
	assert.equal(next.stopReason, 'stop', next.errorMessage);
	assert.ok(next.content.some(block => block.text?.includes('NONE')));
} finally {
	const state = __test.getSharedSession(sessionId);
	if (state) deleteSession(state.ccSessionId, state.cwd, process.env.CLAUDE_CONFIG_DIR);
	__test.resetSharedSession(sessionId);
}
