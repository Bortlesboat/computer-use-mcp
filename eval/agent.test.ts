import type Anthropic from '@anthropic-ai/sdk';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import type {Tool} from '@modelcontextprotocol/sdk/types.js';
import {describe, expect, test} from 'vitest';
import {createServer} from '../src/index.js';
import {errorKind, runAgent} from './agent.ts';
import {Budget, claude, noTokens} from './models.ts';
import {shapes, type Action} from './shapes.ts';

async function connect(server: {connect: (transport: InMemoryTransport) => Promise<void>}): Promise<Client> {
	const [near, far] = InMemoryTransport.createLinkedPair();
	const client = new Client({name: 'test', version: '1.0.0'});
	await server.connect(far);
	await client.connect(near);
	return client;
}

/** A shape in front of a fake desktop that only writes down what it was asked to do. */
async function recorded(name: string) {
	const shipped = (await (await connect(createServer())).listTools()).tools[0] as Tool;
	const actions: Action[] = [];
	const client = await connect(shapes[name]!.proxy!(shipped, async (action) => {
		actions.push(action);
		return {content: [{type: 'text', text: '{"ok": true}'}]};
	}));
	return {client, actions, shipped};
}

const everyAction: Action[] = [
	{action: 'key', text: 'ctrl+s'},
	{action: 'type', text: 'hello'},
	{action: 'mouse_move', coordinate: [10, 20]},
	{action: 'left_click', coordinate: [10, 20]},
	{action: 'left_click'},
	{action: 'left_click_drag', coordinate: [10, 20]},
	{action: 'right_click', coordinate: [10, 20]},
	{action: 'middle_click', coordinate: [10, 20]},
	{action: 'double_click', coordinate: [10, 20]},
	{action: 'scroll', coordinate: [10, 20], text: 'down'},
	{action: 'scroll', coordinate: [10, 20], text: 'up:500'},
	{action: 'get_screenshot'},
	{action: 'get_cursor_position'},
];

describe.each(['per-action', 'hybrid'])('%s', (name) => {
	test('passes every action on unchanged', async () => {
		const {client, actions} = await recorded(name);
		for (const action of everyAction) {
			const {name: tool, input} = shapes[name]!.call(action);
			// eslint-disable-next-line no-await-in-loop
			expect(await client.callTool({name: tool, arguments: input})).not.toHaveProperty('isError', true);
		}

		expect(actions).toEqual(everyAction);
	});

	test('offers every action the shipped tool has, in the same words', async () => {
		const {client, shipped} = await recorded(name);
		const offered = JSON.stringify((await client.listTools()).tools);
		const action = shipped.inputSchema.properties!.action as {description: string};
		const lines = action.description.split('\n').slice(1).filter((line) => !line.startsWith('* scroll'));
		for (const text of [...lines.map((line) => line.replace(/^\* \w+: /, '')), shipped.description!]) {
			expect(offered).toContain(JSON.stringify(text).slice(1, -1));
		}
	});

	test('counts bad arguments', async () => {
		const {client, actions} = await recorded(name);
		const bad = shapes[name]!.call({action: 'left_click', coordinate: [1, 2, 3] as unknown as [number, number]});
		expect(errorKind(await client.callTool({name: bad.name, arguments: bad.input}) as never)).toBe('schema');
		expect(errorKind(await client.callTool({name: 'no_such_tool', arguments: {}}) as never)).toBe('schema');
		expect(actions).toEqual([]);
	});
});

test('sorts errors from the shipped tool by cause', () => {
	const failed = (text: string) => errorKind({isError: true, content: [{type: 'text', text}]});
	expect(failed('Coordinate required for scroll')).toBe('value');
	expect(failed('Invalid key: page')).toBe('value');
	expect(failed('Coordinates (4000, 10) are outside display bounds of 1920x1080')).toBe('value');
	expect(failed('Command failed: xdotool type')).toBe('other');
	expect(errorKind({content: []})).toBeUndefined();
});

describe('the agent loop', () => {
	const usage = {
		input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10_000, output_tokens: 500,
	} as Anthropic.Usage;
	const reply = (stop_reason: string, ...content: unknown[]) => ({content, stop_reason, usage}) as Anthropic.Message;
	const move = (id: string) => ({
		type: 'tool_use', id, name: 'mouse_move', input: {coordinate: [1, 2]},
	});

	test('answers every call in a turn, in order', async () => {
		const {client, actions} = await recorded('per-action');
		const replies = [reply('tool_use', move('a'), move('b')), reply('end_turn', {type: 'text', text: 'Done.'})];
		const result = await runAgent({
			ask: async () => replies.shift()!, server: client, prompt: 'Go.', maxTurns: 5,
		});
		expect(result).toMatchObject({stop: 'end_turn', turns: 2});
		expect(actions).toHaveLength(2);
		expect((result.messages[2]!.content as Anthropic.ToolResultBlockParam[]).map((block) => block.tool_use_id)).toEqual(['a', 'b']);
	});

	test('never runs calls from a refused or cut-off reply', async () => {
		const {client, actions} = await recorded('per-action');
		for (const stop of ['refusal', 'max_tokens']) {
			// eslint-disable-next-line no-await-in-loop
			expect(await runAgent({
				ask: async () => reply(stop, move('a')), server: client, prompt: 'Go.', maxTurns: 5,
			})).toMatchObject({stop, turns: 1, calls: []});
		}

		expect(actions).toEqual([]);
	});

	test('stops at the turn limit', async () => {
		const {client} = await recorded('per-action');
		expect(await runAgent({
			ask: async () => reply('tool_use', move('a')), server: client, prompt: 'Go.', maxTurns: 3,
		})).toMatchObject({stop: 'turn_limit', turns: 3});
	});

	test('stops asking once the money is spent', async () => {
		const requests: unknown[] = [];
		const budget = new Budget(0.02);
		const tokens = noTokens();
		const ask = claude({
			client: {
				messages: {
					async create(request: unknown) {
						requests.push(request);
						return reply('end_turn');
					},
				},
			} as unknown as Anthropic,
			model: 'claude-opus-5-6',
			effort: 'medium',
			tools: [],
			budget,
			onUsage: (used) => budget.add('claude-opus-5-6', used, tokens),
		});
		await ask([]);
		// 1000 x 4 + 2000 x 5 + 10000 x 0.2 + 500 x 20, per million
		expect(budget.spent).toBeCloseTo(0.026, 10);
		await expect(ask([])).rejects.toThrow('Stopped: spent 0.03 of the 0.02 dollar limit');
		expect(requests).toHaveLength(1);
	});
});
