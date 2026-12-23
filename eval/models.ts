import {setTimeout as sleep} from 'node:timers/promises';
import type Anthropic from '@anthropic-ai/sdk';
import type {Ask} from './agent.ts';
import type {Action, Shape} from './shapes.ts';

/** US dollars per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing on December 22, 2026. Haiku's are for prompts up to 100,000 tokens. */
const prices: Record<string, {input: number; cacheWrite: number; cacheRead: number; output: number}> = {
	'claude-opus-5-6': {
		input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20,
	},
	'claude-sonnet-5-6': {
		input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10,
	},
	'claude-haiku-5-5': {
		input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5,
	},
};

export type Tokens = {input: number; cacheWrite: number; cacheRead: number; output: number};
export const noTokens = (): Tokens => ({
	input: 0, cacheWrite: 0, cacheRead: 0, output: 0,
});

/** Adds up what the runs cost and refuses to start another request once the limit is reached. */
export class Budget {
	spent: number;
	readonly limit: number;

	constructor(dollars: number, alreadySpent = 0) {
		this.limit = dollars;
		this.spent = alreadySpent;
	}

	check(): void {
		if (this.spent >= this.limit) {
			throw new BudgetError(`Stopped: spent ${this.spent.toFixed(2)} of the ${this.limit} dollar limit`);
		}
	}

	add(model: string, usage: Anthropic.Usage, tokens: Tokens): number {
		const used: Tokens = {
			input: usage.input_tokens, cacheWrite: usage.cache_creation_input_tokens ?? 0, cacheRead: usage.cache_read_input_tokens ?? 0, output: usage.output_tokens,
		};
		let cost = 0;
		for (const kind of ['input', 'cacheWrite', 'cacheRead', 'output'] as const) {
			tokens[kind] += used[kind];
			cost += used[kind] * prices[model]![kind] / 1e6;
		}

		this.spent += cost;
		return cost;
	}
}

export class BudgetError extends Error {}

export const isClaude = (model: string) => model in prices;

const system = 'You control a Linux desktop with the tools provided. Do the task, then say it is done. Nobody can answer questions, so use your judgment.';

/** Every request in a run is the same except for the messages, which only ever grow. */
export function claude({client, model, effort, tools, budget, onUsage}: {
	client: Anthropic; model: string; effort: 'low' | 'medium' | 'high'; tools: Anthropic.Tool[]; budget: Budget; onUsage: (usage: Anthropic.Usage) => void;
}): Ask {
	return async (messages) => {
		budget.check();
		const reply = await client.messages.create({
			model,
			max_tokens: 16_000,
			system,
			tools,
			messages,
			thinking: {type: 'adaptive', display: 'summarized'},
			output_config: {effort},
			cache_control: {type: 'ephemeral'},
		});
		onUsage(reply.usage);
		return reply;
	};
}

const fakeReply = (content: unknown[], stop_reason: string) => ({content, stop_reason}) as Anthropic.Message;

/** Plays a known way through the task, one call a turn, in the shape's own tools. It needs no API. */
export function scripted(shape: Shape, solution: Action[]): Ask {
	const steps = [...solution, {action: 'get_screenshot'}].map((action) => shape.call(action));
	let step = 0;
	return async () => {
		const call = steps[step];
		step += 1;
		if (!call) {
			return fakeReply([{type: 'text', text: 'Done.'}], 'end_turn');
		}

		// A model takes at least this long to think, and windows need the time to open.
		await sleep(1000);
		return fakeReply([{
			type: 'tool_use', id: `scripted_${step}`, name: call.name, input: call.input,
		}], 'tool_use');
	};
}

/** Does nothing, so every check should fail. */
export const idle: Ask = async () => fakeReply([{type: 'text', text: 'Done.'}], 'end_turn');
