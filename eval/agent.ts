import type Anthropic from '@anthropic-ai/sdk';
import {mcpContent} from '@anthropic-ai/sdk/helpers/beta/mcp';
import type {Client} from '@modelcontextprotocol/sdk/client/index.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';

/** Send the conversation so far and get the next reply. A real model or a fake one. */
export type Ask = (messages: Anthropic.MessageParam[]) => Promise<Anthropic.Message>;

export type CallRecord = {
	turn: number;
	name: string;
	input: unknown;
	/** `schema`: the tool's schema rejected the arguments. `value`: the schema allowed them, but the server couldn't use them. `other`: not about the arguments. */
	error?: 'schema' | 'value' | 'other';
};

export type AgentResult = {
	/** The reply's stop reason, or `turn_limit`. */
	stop: string;
	turns: number;
	calls: CallRecord[];
	modelSeconds: number;
	toolSeconds: number;
	messages: Anthropic.MessageParam[];
};

export function errorKind(result: CallToolResult): CallRecord['error'] {
	if (!result.isError) {
		return undefined;
	}

	const text = result.content.map((block) => block.type === 'text' ? block.text : '').join('\n');
	if (text.startsWith('MCP error -32602')) {
		return 'schema';
	}

	return /^(Text|Coordinate|Scroll direction) required|^Invalid (key|scroll)|^Coordinates .* outside display bounds/.test(text) ? 'value' : 'other';
}

/** The usual loop: ask, run the tool calls in order, send the results back, until the model stops calling tools. */
export async function runAgent({ask, server, prompt, maxTurns}: {ask: Ask; server: Client; prompt: string; maxTurns: number}): Promise<AgentResult> {
	const messages: Anthropic.MessageParam[] = [{role: 'user', content: prompt}];
	const result: AgentResult = {
		stop: 'turn_limit', turns: 0, calls: [], modelSeconds: 0, toolSeconds: 0, messages,
	};

	/* eslint-disable no-await-in-loop */
	while (result.turns < maxTurns) {
		const asked = performance.now();
		const reply = await ask(messages);
		result.modelSeconds += (performance.now() - asked) / 1000;
		result.turns += 1;
		messages.push({role: 'assistant', content: reply.content});
		if (reply.stop_reason !== 'tool_use') {
			result.stop = reply.stop_reason ?? 'unknown';
			break;
		}

		const outputs: Anthropic.ToolResultBlockParam[] = [];
		for (const call of reply.content.filter((block) => block.type === 'tool_use')) {
			const called = performance.now();
			const output = await server.callTool({name: call.name, arguments: call.input as Record<string, unknown>}) as CallToolResult;
			result.toolSeconds += (performance.now() - called) / 1000;
			const error = errorKind(output);
			result.calls.push({
				turn: result.turns, name: call.name, input: call.input, ...(error && {error}),
			});
			outputs.push({
				type: 'tool_result', tool_use_id: call.id, content: output.content.map((block) => mcpContent(block)), is_error: output.isError ?? false,
			});
		}

		messages.push({role: 'user', content: outputs});
	}
	/* eslint-enable no-await-in-loop */

	return result;
}
