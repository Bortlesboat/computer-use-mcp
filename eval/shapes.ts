import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult, Tool} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';

/** One call to the `computer` tool the server ships today. */
export type Action = {action: string; coordinate?: [number, number]; text?: string};
export type Call = {name: string; input: Record<string, unknown>};

export type Shape = {
	name: string;
	/** Environment for the server inside the container. */
	env?: Record<string, string>;
	/** An MCP server that offers this shape and passes every call on to the shipped tool. Leave it out to use the shipped tool as it is. */
	proxy?: (shipped: Tool, run: (action: Action) => Promise<CallToolResult>) => McpServer;
	/** The call a model would make in this shape for a given action. The scripted runs use it. */
	call: (action: Action) => Call;
};

const coordinate = z.array(z.number()).length(2).describe('(x, y): The x (pixels from the left edge) and y (pixels from the top edge) coordinates');
const annotations = {readOnlyHint: false};

/** The wording the server ships, split up so every shape can reuse it word for word. */
function wording(shipped: Tool) {
	const action = shipped.inputSchema.properties?.action as {enum: string[]; description: string};
	const lines = new Map(action.description.split('\n').flatMap((line) => {
		const match = /^\* (\w+): (.*)$/.exec(line);
		return match ? [[match[1]!, match[2]!] as const] : [];
	}));
	for (const name of action.enum) {
		if (!lines.has(name)) {
			throw new Error(`The shipped tool has no description line for "${name}"`);
		}
	}

	return {general: shipped.description ?? '', actions: action.enum, lines};
}

/** `get_screenshot` as its own tool. It also carries the general advice, since the model needs a screenshot first. */
function registerScreenshot(server: McpServer, shipped: Tool, run: (action: Action) => Promise<CallToolResult>): void {
	const {general, lines} = wording(shipped);
	server.registerTool('get_screenshot', {
		description: `${lines.get('get_screenshot')!}\n\n${general}`,
		inputSchema: z.object({}).strict(),
		annotations,
	}, async () => run({action: 'get_screenshot'}));
}

const current: Shape = {
	name: 'current',
	call: (action) => ({name: 'computer', input: {...action}}),
};

/** One tool per action, each with only the arguments it uses. */
const perAction: Shape = {
	name: 'per-action',
	proxy(shipped, run) {
		const server = new McpServer({name: 'per-action', version: '1.0.0'});
		const {actions, lines} = wording(shipped);
		const at = {coordinate};
		const maybeAt = {coordinate: coordinate.optional()};
		const text = {text: z.string().describe('Text to type or key command to execute')};
		const inputs: Record<string, z.ZodRawShape> = {
			key: text, type: text, mouse_move: at, left_click_drag: at, left_click: maybeAt, right_click: maybeAt, middle_click: maybeAt, double_click: maybeAt, get_cursor_position: {},
		};

		registerScreenshot(server, shipped, run);
		for (const action of actions) {
			const input = inputs[action];
			if (input) {
				server.registerTool(action, {description: lines.get(action)!, inputSchema: z.object(input).strict(), annotations}, async (args) => run({action, ...args}));
			}
		}

		// The shipped tool folds direction and amount into `text`. A scroll tool wouldn't.
		server.registerTool('scroll', {
			description: 'Scroll the screen in a specified direction. Moves to the coordinate first.',
			inputSchema: z.object({
				coordinate,
				direction: z.enum(['up', 'down', 'left', 'right']),
				amount: z.number().int().positive().optional().describe('Pixels to scroll (default 300)'),
			}).strict(),
			annotations,
		}, async (args) => run({action: 'scroll', coordinate: args.coordinate as [number, number], text: args.amount === undefined ? args.direction : `${args.direction}:${args.amount}`}));
		return server;
	},
	call({action, ...input}) {
		if (action !== 'scroll') {
			return {name: action, input};
		}

		const [direction, amount] = input.text!.split(':');
		return {name: action, input: {coordinate: input.coordinate, direction, ...(amount && {amount: Number(amount)})}};
	},
};

/** A screenshot tool, and one `input` tool for everything else. */
const hybrid: Shape = {
	name: 'hybrid',
	proxy(shipped, run) {
		const server = new McpServer({name: 'hybrid', version: '1.0.0'});
		const {actions, lines} = wording(shipped);
		const inputs = actions.filter((action) => action !== 'get_screenshot');

		registerScreenshot(server, shipped, run);
		server.registerTool('input', {
			description: 'Use the mouse and keyboard.',
			inputSchema: z.object({
				action: z.enum(inputs).describe(`The action to perform. The available actions are:\n${inputs.map((action) => `* ${action}: ${lines.get(action)!}`).join('\n')}`),
				coordinate: coordinate.optional(),
				text: z.string().optional().describe('Text to type or key command to execute'),
			}).strict(),
			annotations,
		}, async (args) => run(args as Action));
		return server;
	},
	call: (action) => action.action === 'get_screenshot' ? {name: 'get_screenshot', input: {}} : {name: 'input', input: {...action}},
};

/** The current tool, without the red crosshair and the advice about it. */
const noCrosshair: Shape = {
	name: 'no-crosshair',
	env: {COMPUTER_USE_CROSSHAIR: '0'},
	call: current.call,
};

export const shapes = Object.fromEntries([current, perAction, hybrid, noCrosshair].map((shape) => [shape.name, shape]));
