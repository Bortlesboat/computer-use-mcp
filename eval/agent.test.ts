import type Anthropic from '@anthropic-ai/sdk';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import type {CallToolResult, Tool} from '@modelcontextprotocol/sdk/types.js';
import sharp from 'sharp';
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

const ok: CallToolResult = {content: [{type: 'text', text: '{"ok": true}'}]};

/** A shape in front of a fake desktop that only writes down what it was asked to do. */
async function recorded(name: string, {result = ok, sh = async () => ''}: {result?: CallToolResult; sh?: (script: string) => Promise<string>} = {}) {
	const shipped = (await (await connect(createServer())).listTools()).tools[0] as Tool;
	const actions: Action[] = [];
	const client = await connect(shapes[name]!.proxy!(shipped, async (action) => {
		actions.push(action);
		return result;
	}, {sh}));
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

describe.each(['per-action', 'hybrid', 'waits', 'combined', 'auto-screenshot', 'elements', 'one-window'])('%s', (name) => {
	test.skipIf(name === 'auto-screenshot')('passes every action on unchanged', async () => {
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
		for (const text of [...lines.map((line) => line.replace(/^\* \w+: /, '')), ...shipped.description!.split('\n')]) {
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

test('combined-drag goes to the start before it drags', async () => {
	const {client, actions} = await recorded('combined-drag');
	await client.callTool({name: 'left_click_drag', arguments: {start_coordinate: [1, 2], coordinate: [10, 20]}});
	expect(actions).toEqual([{action: 'mouse_move', coordinate: [1, 2]}, {action: 'left_click_drag', coordinate: [10, 20]}]);
	const noStart = await client.callTool({name: 'left_click_drag', arguments: {coordinate: [10, 20]}});
	expect(errorKind(noStart as never)).toBe('schema');
});

test('auto-screenshot adds a screenshot to every action that can change the screen', async () => {
	const {client, actions} = await recorded('auto-screenshot');
	const {content} = await client.callTool({name: 'computer', arguments: {action: 'key', text: 'Return'}});
	expect(content).toHaveLength(2);
	await client.callTool({name: 'computer', arguments: {action: 'get_cursor_position'}});
	await client.callTool({name: 'computer', arguments: {action: 'get_screenshot'}});
	expect(actions.map(({action}) => action)).toEqual(['key', 'get_screenshot', 'get_cursor_position', 'get_screenshot']);
});

test.each(['waits', 'combined'])('%s holds a screenshot back until a second after the last action', async (name) => {
	const {client} = await recorded(name);
	const seconds = async (action: string) => {
		const call = shapes[name]!.call({action});
		const start = performance.now();
		await client.callTool({name: call.name, arguments: call.input});
		return (performance.now() - start) / 1000;
	};

	expect(await seconds('get_screenshot')).toBeLessThan(0.5);
	expect(await seconds('left_click')).toBeLessThan(0.5);
	expect(await seconds('get_screenshot')).toBeGreaterThan(0.9);
	expect(await seconds('get_screenshot')).toBeLessThan(0.5);
});

describe('one-window', () => {
	// A 1000x800 screen, so a screenshot pixel is a screen pixel. The menu sticks out below the first window.
	const scripts: string[] = [];
	const sh = async (script: string) => {
		scripts.push(script);
		return script === 'xdotool getdisplaygeometry'
			? '1000 800'
			: `window 5 110 130 200 100 10 10 30 10 - my notes - Editor
window 6 0 0 1000 800 0 0 0 0 active Browser
menu 120 140 50 300`;
	};

	const screenshot = async () => ({
		content: [
			{type: 'text' as const, text: '{"image_width":1000,"image_height":800}'},
			{
				type: 'image' as const, mimeType: 'image/png', data: (await sharp({
					create: {
						width: 1000, height: 800, channels: 3, background: 'white',
					},
				}).png().toBuffer()).toString('base64'),
			},
		],
	});

	test('lists the windows with their frames', async () => {
		const {client} = await recorded('one-window', {sh});
		const {content} = await client.callTool({name: 'list_windows', arguments: {}}) as CallToolResult;
		expect(content).toEqual([{type: 'text', text: '5 "my notes - Editor" 220x140\n6 "Browser" 1000x800 active'}]);
	});

	test('shows only the window, with room for its open menu, and brings it to the front', async () => {
		const {client} = await recorded('one-window', {sh, result: await screenshot()});
		const {content} = await client.callTool({name: 'computer', arguments: {action: 'get_screenshot', window: 5}}) as CallToolResult;
		expect(content[0]).toEqual({type: 'text', text: '{"image_width":220,"image_height":340}'});
		expect(await sharp(Buffer.from((content[1] as {data: string}).data, 'base64')).metadata()).toMatchObject({width: 220, height: 340});
		expect(scripts).toContain('xdotool windowactivate --sync 5');
	});

	test('counts coordinates from the corner of the window', async () => {
		const {client, actions} = await recorded('one-window', {sh});
		await client.callTool({name: 'computer', arguments: {action: 'left_click', coordinate: [15, 40], window: 5}});
		expect(actions).toEqual([{action: 'left_click', coordinate: [115, 140]}]);

		const outside = await client.callTool({name: 'computer', arguments: {action: 'left_click', coordinate: [220, 40], window: 5}});
		expect(errorKind(outside as never)).toBe('value');
		expect(errorKind(await client.callTool({name: 'computer', arguments: {action: 'left_click', window: 7}}) as never)).toBe('value');
		expect(actions).toHaveLength(1);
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
