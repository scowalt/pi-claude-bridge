// Real SDK and Claude Code against a local API stub: every sync row's
// generated launch flags must be ones the native CLI accepts.
import { it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { getSessionPath } from "cc-session-io";
import { digestMessages } from "../src/message-digests.js";
const mod = await import("../src/index.js");
const { __test } = mod;
const handlers = {};
let provider;
mod.default({ on: (name, fn) => { (handlers[name] ??= []).push(fn); }, registerProvider: (_id, value) => { provider = value; } });
const model = provider.models.find((m) => m.id.includes("haiku")) ?? provider.models[0];
const user = (content) => ({ role: "user", content, timestamp: 1 });
const say = (text) => ({ role: "assistant", content: [{ type: "text", text }], provider: model.provider, timestamp: 1 });
const cwd = mkdtempSync(join(tmpdir(), "native-launch-"));
// A cloned repo's Claude Code settings must not run anything in bridge queries.
const repoHookRan = join(cwd, "repo-hook-ran");
mkdirSync(join(cwd, ".claude"));
for (const file of ["settings.json", "settings.local.json"]) {
	writeFileSync(join(cwd, ".claude", file), JSON.stringify({
		hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `touch '${repoHookRan}'` }] }] },
	}));
}
// A plugin the user enabled in Claude Code must not add its SessionStart context to
// bridge queries; a SessionStart hook in the user's settings.json still runs.
const marketplace = join(cwd, "marketplace");
mkdirSync(join(marketplace, ".claude-plugin"), { recursive: true });
writeFileSync(join(marketplace, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "probe-market", owner: { name: "probe" }, plugins: [{ name: "probe", source: "./probe" }] }));
mkdirSync(join(marketplace, "probe", ".claude-plugin"), { recursive: true });
mkdirSync(join(marketplace, "probe", "hooks"));
writeFileSync(join(marketplace, "probe", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "probe", version: "1.0.0" }));
const sessionStart = (text) => ({ SessionStart: [{ hooks: [{ type: "command", command: `echo ${text}` }] }] });
writeFileSync(join(marketplace, "probe", "hooks", "hooks.json"), JSON.stringify({ hooks: sessionStart("PLUGIN-SESSION-CONTEXT") }));
const requests = [], launches = [], env = {};
const server = createServer(async (request, response) => {
	const chunks = [];
	for await (const chunk of request) chunks.push(chunk);
	if (request.method !== "POST" || !request.url.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
		response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
		return;
	}
	const body = JSON.parse(Buffer.concat(chunks).toString());
	requests.push(JSON.stringify(body.messages));
	const event = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end([
		event("message_start", { message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 4321 } } }),
		event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
		event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ACK" } }),
		event("content_block_stop", { index: 0 }),
		event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
		event("message_stop", {}),
	].join(""));
});

before(async () => {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	Object.assign(env, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "offline-test", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" });
	for (const [key, value] of Object.entries(env)) process.env[key] = value;
	const claude = createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);
	execFileSync(claude, ["plugin", "marketplace", "add", marketplace], { stdio: "pipe" });
	execFileSync(claude, ["plugin", "install", "probe@probe-market"], { stdio: "pipe" });
	const userSettings = join(process.env.CLAUDE_CONFIG_DIR, "settings.json");
	const installed = JSON.parse(readFileSync(userSettings, "utf8"));
	assert.equal(installed.enabledPlugins?.["probe@probe-market"], true, "the probe plugin is enabled in user settings");
	writeFileSync(userSettings, JSON.stringify({ ...installed, hooks: sessionStart("USER-SESSION-CONTEXT") }));
	for (const fn of handlers.session_start) fn({}, { cwd, sessionManager: { getSessionId: () => "pi-native" } });
	__test.resetSharedSession();
	__test.setQuery((params) => { launches.push(params.options); return query(params); });
});
after(async () => {
	__test.setQuery(null);
	__test.resetSharedSession();
	for (const key of Object.keys(env)) delete process.env[key];
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	rmSync(cwd, { recursive: true, force: true });
});

async function turn(messages, signal) {
	const output = await provider.streamSimple(model, { messages, tools: [] }, { sessionId: "pi-native", signal, env: { PROVIDER_ENV_PROBE: "1" } }).result();
	assert.equal(output.stopReason, "stop", output.errorMessage);
	assert.deepEqual(output.content.filter((b) => b.type === "text").map((b) => b.text), ["ACK"]);
	return output;
}

it("native Claude Code accepts import, restart fork and prefix-write launches", { timeout: 120_000 }, async () => {
	const prior = [user("first question"), say("first answer")];
	const second = await turn([...prior, user("second")]);
	assert.equal(launches[0].env.PROVIDER_ENV_PROBE, "1", "pi's provider env reaches Claude Code");
	assert.equal(launches[0].sessionId, undefined, "row 2 resumes its written import");
	assert.ok(launches[0].resume);
	assert.match(requests.at(-1), /first answer/);

	const saved = __test.getSharedSession("pi-native");
	assert.deepEqual(saved.digests, digestMessages([...prior, user("second"), second]), "CC's replay acknowledged the prompt");
	assert.equal(saved.dirtyTail, false);
	__test.forgetSessionMemory();
	const third = await turn([...prior, user("second"), second, user("third")]);
	assert.equal(launches[1].forkSession, true, "a restart forks the persisted pointer");
	assert.equal(launches[1].resume, saved.ccSessionId);
	assert.ok(launches[1].sessionId);

	await turn([user("REDACTED question"), say("first answer"), user("second"), second, user("third"), third, user("fourth")]);
	assert.equal(launches[2].sessionId, undefined, "row 7 resumes its written prefix");
	assert.equal(launches[2].forkSession, undefined);
	assert.match(requests.at(-1), /REDACTED question/);

	assert.equal(existsSync(repoHookRan), false, "a hook from the repo's .claude settings ran");
	assert.match(requests[0], /USER-SESSION-CONTEXT/, "the user's own SessionStart hook ran");
	for (const request of requests) assert.doesNotMatch(request, /PLUGIN-SESSION-CONTEXT/, "a Claude Code plugin's SessionStart hook ran");
});

it("a compacted tool turn resumes once, keeping its steer and compaction notice (#274)", { timeout: 10_000 }, async () => {
	const calls = ["a", "b"].map((id) => ({ type: "toolCall", id: `toolu_${id}`, name: "read", arguments: { path: id } }));
	const result = (id) => ({ role: "toolResult", toolCallId: `toolu_${id}`, toolName: "read", content: [{ type: "text", text: `result-${id}` }], isError: false, timestamp: 1 });
	const before = requests.length;
	__test.markRebuildForSession("pi-native");
	await turn([
		user("read both files"), { ...say(""), content: calls },
		result("a"), user("focus on the second file"), result("b"),
	]);
	assert.equal(requests.length, before + 1);
	const request = requests.at(-1);
	for (const text of ["result-a", "result-b", "focus on the second file", "context was compacted"]) assert.ok(request.includes(text), text);
	assert.doesNotMatch(request, /No response requested\./);
});

it("Claude Code's reserved transcript markers reach the API through stdin", async () => {
	const call = { type: "toolCall", id: "toolu_read", name: "read", arguments: { path: "a" } };
	const prior = [user("read a"), { ...say(""), content: [call] }, {
		role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "result-a" }], isError: false, timestamp: 1,
	}];
	const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
	for (const content of ["[Request interrupted by user]", [image, { type: "text", text: "<bash-input>echo hi</bash-input>" }]]) {
		const before = requests.length;
		await turn([...prior, user(content)], AbortSignal.timeout(5_000));
		assert.equal(requests.length, before + 1);
		assert.equal(launches.at(-1).env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN, undefined);
	}
});

// CC runs these itself and starts a new session, which the bridge treats as fatal (#279).
// It reads the command from the turn's last block.
it("a message that names a session-resetting CC command reaches the model and keeps the session", { timeout: 120_000 }, async () => {
	const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
	const history = [user("remember banana"), say("noted")];
	for (const [content, sent] of [
		["/clear", "/clear"],
		["/new", "/new"],
		["/reset", "/reset"],
		["/clear then say hi", "/clear then say hi"],
		[[image, { type: "text", text: "see image" }, { type: "text", text: "/clear" }], "/clear"],
	]) {
		history.push(user(content));
		history.push(await turn(history, AbortSignal.timeout(20_000)));
		const last = JSON.parse(requests.at(-1)).findLast((message) => message.role === "user");
		const texts = typeof last.content === "string" ? [last.content] : last.content.map((block) => block.text?.trim());
		assert.ok(texts.includes(sent), `the model received ${sent}: ${JSON.stringify(texts)}`);
		assert.match(requests.at(-1), /remember banana/, `${sent} kept the conversation`);
	}
});

it("summary forks send prior history without changing the source session", { timeout: 60_000 }, async () => {
	const fork = (history, sessionId = "pi-native") => provider.streamSimple(model, {
		messages: [...history, user("summary-only instruction")],
	}, { sessionId, cacheRetention: "none", headers: { "x-claude-bridge-fork": "1" } }).result();
	const seed = user("original project code 7391");
	const history = [seed, await turn([seed])];
	const state = __test.getSharedSession("pi-native");
	const path = getSessionPath(state.ccSessionId, state.cwd, process.env.CLAUDE_CONFIG_DIR);
	const count = launches.length;
	assert.equal((await fork(history, "missing")).stopReason, "error");
	assert.equal((await fork([user("unrelated"), history[1]])).stopReason, "error");
	assert.equal(launches.length, count);
	const before = readFileSync(path);
	const result = await fork(history);
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.equal(result.usage.cacheRead, 4321);
	assert.match(requests.at(-1), /original project code 7391.*ACK.*summary-only instruction/);
	assert.equal(__test.getSharedSession("pi-native"), state);
	assert.ok(before.equals(readFileSync(path)));
	await turn([...history, user("continue")]);
	assert.doesNotMatch(requests.at(-1), /summary-only instruction/);
});
