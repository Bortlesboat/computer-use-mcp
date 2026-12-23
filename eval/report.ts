// Prints the results as Markdown tables: node eval/report.ts eval/results/latest
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import type {CallRecord} from './agent.ts';
import {seeded} from './random.ts';

type Run = {
	shape: string; model: string; task: string; attempt: number; pass: boolean; stop: string; turns: number; calls: CallRecord[]; modelSeconds: number; toolSeconds: number; cost: number;
};

const folder = process.argv[2] ?? 'eval/results/latest';
const runs = readdirSync(folder).map((name) => join(folder, name, 'run.json')).filter((file) => existsSync(file)).map((file) => JSON.parse(readFileSync(file, 'utf8')) as Run);
const unique = (key: 'shape' | 'model' | 'task') => [...new Set(runs.map((run) => run[key]))].sort();
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const badArguments = (run: Run) => run.calls.filter((call) => call.error === 'schema' || call.error === 'value').length;
const seconds = (run: Run) => run.modelSeconds + run.toolSeconds;
const isScreenshot = ({name, input}: CallRecord) => name === 'get_screenshot' || (input as {action?: string}).action === 'get_screenshot';
/** Screenshots asked for straight after another one, which mostly means that one came too early. */
const lookedAgain = (run: Run) => run.calls.filter((call, index) => index > 0 && isScreenshot(call) && isScreenshot(run.calls[index - 1]!)).length;

/** 95% Wilson interval for a pass rate, in percent. */
function wilson(passes: number, total: number): string {
	const z = 1.96;
	const rate = passes / total;
	const middle = (rate + ((z * z) / (2 * total))) / (1 + ((z * z) / total));
	const spread = z * Math.sqrt(((rate * (1 - rate)) / total) + ((z * z) / (4 * total * total))) / (1 + ((z * z) / total));
	return `${Math.round(100 * (middle - spread))}-${Math.round(100 * (middle + spread))}%`;
}

/** The difference from `current` in the same model and task, averaged, with a 95% interval from resampling the tries. */
function versusCurrent(shape: string, measure: (run: Run) => number): string {
	const cells = unique('model').flatMap((model) => unique('task').map((task) => {
		const of = (name: string) => runs.filter((run) => run.shape === name && run.model === model && run.task === task).map(measure);
		return {mine: of(shape), current: of('current')};
	})).filter(({mine, current}) => mine.length > 0 && current.length > 0);
	if (shape === 'current' || cells.length === 0) {
		return '';
	}

	const random = seeded(1);
	const resample = (values: number[]) => values.map(() => values[Math.floor(random() * values.length)]!);
	const difference = (draw: (values: number[]) => number[]) => mean(cells.map(({mine, current}) => mean(draw(mine)) - mean(draw(current))));
	const draws = Array.from({length: 2000}, () => difference(resample)).sort((a, b) => a - b);
	const signed = (value: number) => `${value > 0 ? '+' : ''}${value.toFixed(1)}`;
	return `${signed(difference((values) => values))} (${signed(draws[50]!)} to ${signed(draws[1949]!)})`;
}

function table(header: string[], rows: (string | number)[][]): void {
	console.log([header, header.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n'), '\n');
}

function summary(group: Run[]): (string | number)[] {
	const passes = group.filter((run) => run.pass).length;
	const calls = group.flatMap((run) => run.calls).length;
	return [`${passes}/${group.length}`, wilson(passes, group.length), mean(group.map((run) => run.calls.length)).toFixed(1), mean(group.map(lookedAgain)).toFixed(1), mean(group.map((run) => run.turns)).toFixed(1), mean(group.map(seconds)).toFixed(0), `${group.map(badArguments).reduce((a, b) => a + b, 0)}/${calls}`, mean(group.map((run) => run.cost)).toFixed(3)];
}

const columns = ['Passed', '95% range', 'Tool calls', 'Looked again', 'Turns', 'Seconds', 'Bad arguments', 'Dollars'];
console.log(`${runs.length} runs. Tool calls, turns, seconds and dollars are averages per run. "Looked again" counts screenshots taken straight after another screenshot.\n`);
table(['Shape', ...columns], unique('shape').map((shape) => [shape, ...summary(runs.filter((run) => run.shape === shape))]));
console.log('Difference from `current`, same model and task, with a 95% range:\n');
table(['Shape', 'Tool calls', 'Seconds'], unique('shape').filter((shape) => shape !== 'current').map((shape) => [shape, versusCurrent(shape, (run) => run.calls.length), versusCurrent(shape, seconds)]));
table(['Model', 'Shape', ...columns], unique('model').flatMap((model) => unique('shape').map((shape) => runs.filter((run) => run.model === model && run.shape === shape)).filter((group) => group.length > 0).map((group) => [model, group[0]!.shape, ...summary(group)])));
table(['Task', ...unique('shape')], unique('task').map((task) => [task, ...unique('shape').map((shape) => {
	const group = runs.filter((run) => run.task === task && run.shape === shape);
	return group.length === 0 ? '-' : `${group.filter((run) => run.pass).length}/${group.length}, ${mean(group.map((run) => run.calls.length)).toFixed(1)} calls`;
})]));
