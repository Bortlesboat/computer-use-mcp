// Runs every shape, model, task and try, and saves what happened.
//
//   node eval/run.ts --model scripted,idle          no API calls: proves the tasks and checks work
//   node eval/run.ts --tries 3 --budget 40          the real thing, needs ANTHROPIC_API_KEY
import {execFileSync} from 'node:child_process';
import {
	existsSync, mkdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import Anthropic from '@anthropic-ai/sdk';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {runAgent, type Ask} from './agent.ts';
import {Desktop} from '../e2e/desktop.ts';
import {
	Budget, BudgetError, claude, idle, isClaude, noTokens, scripted,
} from './models.ts';
import {seeded} from './random.ts';
import {shapes, type Shape} from './shapes.ts';
import {tasks, type Task} from './tasks.ts';

const {values: options} = parseArgs({
	options: {
		shape: {type: 'string', default: Object.keys(shapes).join(',')},
		model: {type: 'string', default: 'claude-opus-5-6,claude-sonnet-5-6'},
		task: {type: 'string', default: tasks.map((task) => task.name).join(',')},
		tries: {type: 'string', default: '1'},
		effort: {type: 'string', default: 'medium'},
		turns: {type: 'string', default: '40'},
		budget: {type: 'string', default: '5'},
		parallel: {type: 'string', default: '2'},
		out: {type: 'string', default: 'eval/results/latest'},
	},
});

type Job = {shape: Shape; model: string; task: Task; attempt: number};

const pick = <T>(names: string, from: Record<string, T>): T[] => names.split(',').map((name) => {
	const found = from[name];
	if (!found) {
		throw new Error(`Unknown name "${name}". Choose from: ${Object.keys(from).join(', ')}`);
	}

	return found;
});

/** Shuffle the same way every time, so slow or busy spells are spread over all shapes. */
function shuffle<T>(items: T[]): T[] {
	const random = seeded(81);
	return items.map((item) => ({item, order: random()})).sort((a, b) => a.order - b.order).map(({item}) => item);
}

/** Connect to the shipped tool, or to a proxy that offers the same actions in another shape. */
async function connect(shape: Shape, desktop: Desktop): Promise<{server: Client; close: () => Promise<void>}> {
	const shipped = await desktop.connect(shape.env);
	if (!shape.proxy) {
		return {server: shipped, close: async () => shipped.close()};
	}

	const {tools} = await shipped.listTools();
	const proxy = shape.proxy(tools[0]!, async (action) => shipped.callTool({name: 'computer', arguments: action}) as Promise<CallToolResult>, desktop);
	const [near, far] = InMemoryTransport.createLinkedPair();
	const server = new Client({name: 'toolset-eval', version: '1.0.0'});
	await proxy.connect(far);
	await server.connect(near);
	return {
		server,
		async close() {
			await server.close();
			await shipped.close();
		},
	};
}

/** Save the conversation, with each screenshot as its own file. */
function saveMessages(folder: string, messages: Anthropic.MessageParam[]): void {
	let screenshots = 0;
	writeFileSync(join(folder, 'messages.json'), JSON.stringify(messages, (_key, value) => {
		if (value?.type === 'base64' && typeof value.data === 'string') {
			screenshots += 1;
			const file = `screenshot-${String(screenshots).padStart(2, '0')}.png`;
			writeFileSync(join(folder, file), Buffer.from(value.data, 'base64'));
			return {type: 'file', file};
		}

		return value;
	}, '\t'));
}

const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {encoding: 'utf8'}).trim();
// The amount spent is kept with the results, so the limit also holds when a stopped run continues.
mkdirSync(options.out, {recursive: true});
const ledger = join(options.out, 'spent.txt');
const budget = new Budget(Number(options.budget), existsSync(ledger) ? Number(readFileSync(ledger, 'utf8')) : 0);
const anthropic = options.model.split(',').some(isClaude) ? new Anthropic({maxRetries: 5}) : undefined;

async function runJob({shape, model, task, attempt}: Job): Promise<string> {
	const folder = join(options.out, [shape.name, model, task.name, attempt].join('.'));
	if (existsSync(join(folder, 'run.json'))) {
		return 'already done';
	}

	const desktop = new Desktop(shape.image);
	try {
		await desktop.start();
		await task.setup?.(desktop);
		const {server, close} = await connect(shape, desktop);
		const tokens = noTokens();
		let cost = 0;
		let ask: Ask = model === 'idle' ? idle : scripted(shape, task.solution);
		if (isClaude(model)) {
			const {tools} = await server.listTools();
			ask = claude({
				client: anthropic!,
				model,
				effort: options.effort as 'low' | 'medium' | 'high',
				tools: tools.map(({name, description, inputSchema}) => ({name, description: description ?? '', input_schema: inputSchema as Anthropic.Tool.InputSchema})),
				budget,
				onUsage(usage) {
					cost += budget.add(model, usage, tokens);
					writeFileSync(ledger, String(budget.spent));
				},
			});
		}

		const {messages, ...result} = await runAgent({
			ask, server, prompt: task.prompt, maxTurns: Number(options.turns),
		});
		const {pass, saw} = await task.check(desktop);
		await close();

		mkdirSync(folder, {recursive: true});
		saveMessages(folder, messages);
		const summary = {
			shape: shape.name, model, task: task.name, attempt, pass: pass && result.stop === 'end_turn', saw, ...result, tokens, cost, effort: options.effort, commit, finished: new Date().toISOString(),
		};
		writeFileSync(join(folder, 'run.json'), JSON.stringify(summary, null, '\t'));
		return `${summary.pass ? 'pass' : 'FAIL'}  ${result.calls.length} calls, ${result.calls.filter((call) => call.error).length} errors, stop ${result.stop}, saw ${saw}`;
	} finally {
		await desktop.stop();
	}
}

const jobs = shuffle(Array.from({length: Number(options.tries)}, (_, index) => index + 1).flatMap((attempt) => pick(options.task, Object.fromEntries(tasks.map((task) => [task.name, task]))).flatMap((task) => options.model.split(',').flatMap((model) => pick(options.shape, shapes).map((shape): Job => ({
	shape, model, task, attempt,
}))))));

let done = 0;
let problems = 0;
async function worker(): Promise<void> {
	for (let job = jobs.shift(); job; job = jobs.shift()) {
		done += 1;
		const label = `${job.shape.name} / ${job.model} / ${job.task.name} / ${job.attempt}`;
		try {
			// eslint-disable-next-line no-await-in-loop
			console.log(`${String(done).padStart(3)}  ${label}  ${await runJob(job)}`);
		} catch (error) {
			if (error instanceof BudgetError || error instanceof Anthropic.AuthenticationError) {
				jobs.length = 0;
			}

			problems += 1;
			console.log(`  !  ${label}  not saved, run it again: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

await Promise.all(Array.from({length: Number(options.parallel)}, worker));
console.log(`\nSpent ${budget.spent.toFixed(2)} dollars of ${budget.limit}. Results are in ${options.out}`);
process.exitCode = problems === 0 ? 0 : 1;
