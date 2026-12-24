import type { Tool } from "@earendil-works/pi-ai";

/** Claude Code models expect bash to time out (CC's default is 120s); pi's bash has no
 *  default. The tool_call hook in index.ts applies this one. */
export const BASH_DEFAULT_TIMEOUT_SECONDS = 120;

/** pi's bash says it has "no default timeout", which that hook makes untrue under the
 *  bridge. Returns a copy: other providers send pi's own tool object, where it holds. */
export function describeBashTimeout(tool: Tool): Tool {
	const parameters = tool.parameters as { properties?: Record<string, object> };
	const { timeout, background } = parameters.properties ?? {};
	if (tool.name !== "bash" || !timeout) return tool;

	const exception = background ? ", unless it sets `background: true`" : "";
	return {
		...tool,
		description: `${tool.description} A command with no \`timeout\` is stopped after ${BASH_DEFAULT_TIMEOUT_SECONDS} seconds${exception}. `
			+ "Before you run one that can take longer, such as a build or a test suite, set `timeout` to more seconds than it needs.",
		parameters: {
			...parameters,
			properties: {
				...parameters.properties,
				timeout: { ...timeout, description: `Timeout in seconds (optional, default ${BASH_DEFAULT_TIMEOUT_SECONDS}${exception})` },
			},
		} as Tool["parameters"],
	};
}
