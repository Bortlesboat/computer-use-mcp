import {setTimeout as sleep} from 'node:timers/promises';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult, Tool} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {
	crop, openWindows, screenSize, type Screen,
} from './windows.ts';

/** One call to the `computer` tool the server ships today. */
export type Action = {action: string; coordinate?: [number, number]; text?: string};
export type Call = {name: string; input: Record<string, unknown>};
type Run = (action: Action) => Promise<CallToolResult>;

export type Shape = {
	name: string;
	/** Environment for the server inside the container. */
	env?: Record<string, string>;
	/** The Docker image to run it in, if it isn't the one from `e2e/`. */
	image?: string;
	/** An MCP server that offers this shape and passes every call on to the shipped tool. Leave it out to use the shipped tool as it is. */
	proxy?: (shipped: Tool, run: Run, desktop: Screen) => McpServer;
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

/** The arguments the shipped tool takes, for shapes that keep one tool with an `action`. */
function actionInput(actions: string[], lines: Map<string, string>) {
	return z.object({
		action: z.enum(actions).describe(`The action to perform. The available actions are:\n${actions.map((action) => `* ${action}: ${lines.get(action)!}`).join('\n')}`),
		coordinate: coordinate.optional(),
		text: z.string().optional().describe('Text to type or key command to execute'),
	}).strict();
}

/** The shipped `computer` tool with something changed around each call, and maybe a line added to its description. */
function wrapped(shipped: Tool, run: Run, addition = ''): McpServer {
	const server = new McpServer({name: 'wrapped', version: '1.0.0'});
	const {general, actions, lines} = wording(shipped);
	server.registerTool('computer', {
		description: general.replace('\n', `${addition}\n`), inputSchema: actionInput(actions, lines), annotations,
	}, async (args) => run(args as Action));
	return server;
}

/** Actions that don't change anything on the screen. */
const looks = new Set(['get_screenshot', 'get_cursor_position']);
/** How long the screen gets to react to an action, in milliseconds. */
const reaction = 1000;

/** `get_screenshot` as its own tool. It also carries the general advice, since the model needs a screenshot first. */
function registerScreenshot(server: McpServer, shipped: Tool, run: Run): void {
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

function perActionServer(shipped: Tool, run: Run, options: {without?: string} = {}): McpServer {
	const server = new McpServer({name: 'per-action', version: '1.0.0'});
	const {actions, lines} = wording(shipped);
	const at = {coordinate};
	const maybeAt = {coordinate: coordinate.optional()};
	const text = {text: z.string().describe('Text to type or key command to execute')};
	const inputs: Record<string, z.ZodRawShape> = {
		key: text, type: text, mouse_move: at, left_click_drag: at, left_click: maybeAt, right_click: maybeAt, middle_click: maybeAt, double_click: maybeAt, get_cursor_position: {},
	};

	registerScreenshot(server, shipped, run);
	for (const action of actions.filter((name) => name !== options.without)) {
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
}

/** One tool per action, each with only the arguments it uses. */
const perAction: Shape = {
	name: 'per-action',
	proxy: (shipped, run) => perActionServer(shipped, run),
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
			description: 'Use the mouse and keyboard.', inputSchema: actionInput(inputs, lines), annotations,
		}, async (args) => run(args as Action));
		return server;
	},
	call: (action) => action.action === 'get_screenshot' ? {name: 'get_screenshot', input: {}} : {name: 'input', input: {...action}},
};

const crosshairOff = {COMPUTER_USE_CROSSHAIR: '0'};

/** The current tool, without the red crosshair and the advice about it. */
const noCrosshair: Shape = {
	name: 'no-crosshair',
	env: crosshairOff,
	call: current.call,
};

/** Hold a screenshot back until a second after the last action, so it shows what the action did. */
function waiting(run: Run): Run {
	let ready = 0;
	return async (action) => {
		if (action.action === 'get_screenshot') {
			await sleep(Math.max(0, ready - Date.now()));
		}

		const result = await run(action);
		if (!looks.has(action.action)) {
			ready = Date.now() + reaction;
		}

		return result;
	};
}

/** The current tool, but a screenshot waits until a second after the last action. */
const waits: Shape = {
	name: 'waits',
	proxy: (shipped, run) => wrapped(shipped, waiting(run)),
	call: current.call,
};

/** The idea in #75: the current tool, and an optional `wait_ms`, so the model decides whether a screenshot should wait. */
const waitArgument: Shape = {
	name: 'wait-argument',
	proxy(shipped, run) {
		const server = new McpServer({name: 'wait-argument', version: '1.0.0'});
		const {general, actions, lines} = wording(shipped);
		server.registerTool('computer', {
			description: general,
			inputSchema: actionInput(actions, lines).extend({wait_ms: z.number().int().min(0).max(10_000).optional().describe('How long to wait before a screenshot, in milliseconds, so the screen has time to react to your last action (default 0)')}),
			annotations,
		}, async ({wait_ms: wait = 0, ...args}) => {
			await sleep(wait);
			return run(args as Action);
		});
		return server;
	},
	call: current.call,
};

/** Tells whether the crosshair is still worth it when screenshots aren't too early. */
const waitsNoCrosshair: Shape = {...waits, name: 'waits-no-crosshair', env: crosshairOff};

/** One tool per action, screenshots that wait, and no crosshair. */
const combined: Shape = {
	...perAction,
	name: 'combined',
	env: crosshairOff,
	proxy: (shipped, run, desktop) => perAction.proxy!(shipped, waiting(run), desktop),
};

/** `combined`, but a drag says where it starts. The shipped tool drags from wherever the cursor is. */
const combinedDrag: Shape = {
	...combined,
	name: 'combined-drag',
	proxy(shipped, run) {
		const settled = waiting(run);
		const server = perActionServer(shipped, settled, {without: 'left_click_drag'});
		server.registerTool('left_click_drag', {
			description: 'Click and drag the cursor from start_coordinate to coordinate on the screen.', inputSchema: z.object({start_coordinate: coordinate, coordinate}).strict(), annotations,
		}, async (args) => {
			const moved = await settled({action: 'mouse_move', coordinate: args.start_coordinate as [number, number]});
			return moved.isError ? moved : settled({action: 'left_click_drag', coordinate: args.coordinate as [number, number]});
		});
		return server;
	},
};

/** The current tool, but every action returns a screenshot taken a second later. */
const autoScreenshot: Shape = {
	name: 'auto-screenshot',
	proxy: (shipped, run) => wrapped(shipped, async (action) => {
		const result = await run(action);
		if (looks.has(action.action) || result.isError) {
			return result;
		}

		await sleep(reaction);
		const screenshot = await run({action: 'get_screenshot'});
		return {content: [...result.content, ...screenshot.content]};
	}, '\n* Every action returns a screenshot taken a second after it, so you only need get_screenshot to look again without doing anything.'),
	call: current.call,
};

/** The current tool, and one that lists what's on the screen from the accessibility tree. */
const elements: Shape = {
	name: 'elements',
	image: 'computer-use-mcp-desktop-accessible',
	proxy(shipped, run, desktop) {
		const server = wrapped(shipped, run);
		server.registerTool('get_elements', {
			description: `List the windows, buttons, fields, links, menus and text on the screen, with the coordinates of each one's center, what it contains and whether it's checked.
* This comes from the accessibility tree. The coordinates are exact and can be used with the computer tool as they are.
* Always prefer this over a screenshot for finding and checking things. Some apps leave things out, so take a screenshot if something seems to be missing.`,
			inputSchema: z.object({}).strict(),
			annotations: {readOnlyHint: true},
		}, async () => {
			const {width, height, scale} = await screenSize(desktop);
			return {content: [{type: 'text', text: await desktop.sh(`python3 /desktop/elements.py ${width} ${height} ${scale}`)}]};
		});
		return server;
	},
	call: current.call,
};

/** The current tool, which can also work inside one window: a screenshot of just that window, and coordinates from its corner. */
const oneWindow: Shape = {
	name: 'one-window',
	proxy(shipped, run, desktop) {
		const server = new McpServer({name: 'one-window', version: '1.0.0'});
		const {general, actions, lines} = wording(shipped);
		server.registerTool('list_windows', {
			description: 'List the open windows, with the id, title and size of each. The last one is on top.', inputSchema: z.object({}).strict(), annotations: {readOnlyHint: true},
		}, async () => {
			const {windows} = await openWindows(desktop);
			return {content: [{type: 'text', text: windows.map((window) => `${window.id} "${window.title}" ${window.right - window.left}x${window.bottom - window.top}${window.active ? ' active' : ''}`).join('\n') || 'No windows are open.'}]};
		});
		server.registerTool('computer', {
			description: general.replace('\n', '\n* When you work in one window, get its id from list_windows and pass it as `window` in every call. A screenshot then shows only that window, and coordinates count from its top left corner. Leave `window` out to see and use the whole screen.\n'),
			inputSchema: actionInput(actions, lines).extend({window: z.number().int().optional().describe('The id of the window to work in, from list_windows')}),
			annotations,
		}, async ({window: id, ...args}) => {
			const action = args as Action;
			if (id === undefined) {
				return run(action);
			}

			const {windows, menus} = await openWindows(desktop);
			const window = windows.find((candidate) => candidate.id === id);
			if (!window) {
				throw new Error(`Invalid window: ${id}. Use list_windows to see which are open`);
			}

			if (!window.active) {
				await desktop.sh(`xdotool windowactivate --sync ${id}`);
				await sleep(300);
			}

			// An open menu can stick out of its window.
			const view = {...window, right: Math.max(window.right, ...menus.map((menu) => menu.right)), bottom: Math.max(window.bottom, ...menus.map((menu) => menu.bottom))};
			if (action.coordinate) {
				const [x, y] = action.coordinate;
				if (x < 0 || y < 0 || x >= view.right - view.left || y >= view.bottom - view.top) {
					throw new Error(`Coordinates (${x}, ${y}) are outside the window, which is ${view.right - view.left}x${view.bottom - view.top}`);
				}

				action.coordinate = [x + view.left, y + view.top];
			}

			const result = await run(action);
			const [first, picture] = result.content;
			if (action.action === 'get_cursor_position' && first?.type === 'text') {
				const {x, y} = JSON.parse(first.text) as {x: number; y: number};
				return {content: [{type: 'text', text: JSON.stringify({x: x - view.left, y: y - view.top})}]};
			}

			if (picture?.type !== 'image') {
				return result;
			}

			return {
				content: [
					{type: 'text', text: JSON.stringify({image_width: view.right - view.left, image_height: view.bottom - view.top})},
					{...picture, data: await crop(picture.data, view)},
				],
			};
		});
		return server;
	},
	call: current.call,
};

export const shapes = Object.fromEntries([current, perAction, hybrid, noCrosshair, waits, waitsNoCrosshair, combined, combinedDrag, autoScreenshot, elements, oneWindow, waitArgument].map((shape) => [shape.name, shape]));
