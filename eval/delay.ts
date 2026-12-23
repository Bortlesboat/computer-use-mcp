// How long after an action does a screenshot show what it did? Plays the known solutions with different waits,
// and compares each screenshot with one taken two seconds later. No API calls.
//
//   node eval/delay.ts
import {setTimeout as sleep} from 'node:timers/promises';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import sharp from 'sharp';
import {Desktop} from '../e2e/desktop.ts';
import {tasks} from './tasks.ts';

const waits = [0, 100, 200, 300, 500, 750, 1000, 1500];
const jobs = waits.flatMap((wait) => tasks.map((task) => ({wait, task})));
const right = new Map(waits.map((wait) => [wait, [] as boolean[]]));

/** Whether two screenshots show the same thing. A blinking text cursor doesn't count. */
async function same(first: string, second: string): Promise<boolean> {
	const [a, b] = await Promise.all([first, second].map(async (data) => sharp(Buffer.from(data, 'base64')).greyscale().raw().toBuffer()));
	return a!.reduce((changed, value, index) => changed + (Math.abs(value - b![index]!) > 24 ? 1 : 0), 0) < 60;
}

async function worker(): Promise<void> {
	for (let job = jobs.shift(); job; job = jobs.shift()) {
		const {task, wait} = job;
		const desktop = new Desktop();
		/* eslint-disable no-await-in-loop */
		try {
			await desktop.start();
			await task.setup?.(desktop);
			const server = await desktop.connect({COMPUTER_USE_CROSSHAIR: '0'});
			const screenshot = async () => {
				const {content} = await server.callTool({name: 'computer', arguments: {action: 'get_screenshot'}}) as CallToolResult;
				return (content[1] as {data: string}).data;
			};

			for (const action of task.solution) {
				await server.callTool({name: 'computer', arguments: action});
				await sleep(wait);
				const early = await screenshot();
				await sleep(2000);
				right.get(wait)!.push(await same(early, await screenshot()));
			}

			await server.close();
		} finally {
			await desktop.stop();
		}
		/* eslint-enable no-await-in-loop */
	}
}

await Promise.all(Array.from({length: 4}, worker));
console.log('| Wait (ms) | Screenshots that already showed the result |\n| --- | --- |');
for (const [wait, results] of right) {
	const passed = results.filter(Boolean).length;
	console.log(`| ${wait} | ${passed}/${results.length} (${Math.round(100 * passed / results.length)}%) |`);
}
