import { it } from "node:test";
import assert from "node:assert/strict";
import { createBashToolDefinition, createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { activateWithMockPi } from "./lib/mock-pi.mjs";
import { QueryContext } from "../src/query-state.js";

const { __test } = await import("../src/index.js");

const onToolCall = activateWithMockPi().get("tool_call");
const run = (provider, toolName, input) => {
	onToolCall({ type: "tool_call", toolCallId: "t", toolName, input }, { model: { provider } });
	return input;
};

it("bash runs with a 120s default timeout only under the bridge's models", () => {
	assert.deepEqual(run("claude-bridge", "bash", { command: "ls" }), { command: "ls", timeout: 120 });
	assert.deepEqual(run("claude-bridge", "bash", { command: "ls", timeout: 5 }), { command: "ls", timeout: 5 });
	assert.deepEqual(run("claude-bridge", "bash", { command: "ls", background: true }), { command: "ls", background: true });
	assert.deepEqual(run("claude-bridge", "bash", { command: "ls", background: false }), { command: "ls", background: false, timeout: 120 });
	assert.deepEqual(run("claude-bridge", "bash", { command: "ls", background: true, timeout: 5 }), { command: "ls", background: true, timeout: 5 });
	assert.deepEqual(run("claude-bridge", "read", { path: "a" }), { path: "a" });
	assert.deepEqual(run("anthropic", "bash", { command: "ls" }), { command: "ls" });
});

/** The tools as Claude Code lists them from the bridge's MCP server. */
async function listTools(...tools) {
	const [server] = Object.values(__test.buildMcpServers(__test.resolveMcpTools({ messages: [], tools }).mcpTools, new QueryContext()));
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test", version: "1.0.0" });
	await Promise.all([server.instance.connect(serverSide), client.connect(clientSide)]);
	return (await client.listTools()).tools;
}

it("the bash tool Claude sees names the default timeout that runs, and how to raise it", async () => {
	const piBash = createBashToolDefinition(process.cwd());
	const before = JSON.stringify(piBash);
	const [bash] = await listTools(piBash);
	const applied = run("claude-bridge", "bash", { command: "ls" }).timeout;

	assert.ok(bash.description.startsWith(piBash.description), "pi's own description is kept");
	assert.match(bash.description, new RegExp(`no \`timeout\` is stopped after ${applied} seconds.*set \`timeout\``));
	assert.match(bash.inputSchema.properties.timeout.description, new RegExp(`default ${applied}\\b`));
	assert.doesNotMatch(JSON.stringify(bash), /no default timeout/);
	assert.equal(JSON.stringify(piBash), before, "pi's tool, which other providers also send, is unchanged");
});

it("a bash tool with a background option says those calls get no default", async () => {
	const piBash = createBashToolDefinition(process.cwd());
	const properties = { ...piBash.parameters.properties, background: { type: "boolean" } };
	const [bash] = await listTools({ ...piBash, parameters: { ...piBash.parameters, properties } });
	assert.match(bash.description, /unless it sets `background: true`/);
});

it("tools without the default keep their description", async () => {
	const read = createReadToolDefinition(process.cwd());
	const noTimeout = { name: "bash", description: "Run it", parameters: { type: "object", properties: { command: { type: "string" } } } };
	const listed = await listTools(read, noTimeout);
	assert.deepEqual(listed.map((tool) => tool.description), [read.description, "Run it"]);
});
