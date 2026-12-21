import {isDeepStrictEqual} from 'node:util';
import type {Desktop} from '../e2e/desktop.ts';
import type {Action} from './shapes.ts';

export type Task = {
	name: string;
	prompt: string;
	setup?: (desktop: Desktop) => Promise<void>;
	/** Read the result from files and windows, never from pixels. */
	check: (desktop: Desktop) => Promise<{pass: boolean; saw: string}>;
	/** A known way through, so a scripted run can prove the task and its check work. */
	solution: Action[];
};

type SiteEvent = {shown?: string; sent?: Record<string, string>};
const siteEvents = async (desktop: Desktop): Promise<SiteEvent[]> => (await desktop.sh('cat /tmp/site.jsonl 2>/dev/null || true')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as SiteEvent);

async function openBrowser(desktop: Desktop, path: string): Promise<void> {
	await desktop.open(`firefox-esr http://localhost:8000${path}`, '--class firefox-esr');
	await desktop.waitFor(`grep -q '"shown":"${path}"' /tmp/site.jsonl`);
}

const click = (x: number, y: number): Action => ({action: 'left_click', coordinate: [x, y]});
const doubleClick = (x: number, y: number): Action => ({action: 'double_click', coordinate: [x, y]});
const key = (text: string): Action => ({action: 'key', text});
const type = (text: string): Action => ({action: 'type', text});

const signup = {
	name: 'Robin Ellery', email: 'robin.ellery@example.com', workshop: 'Gear tuning', experience: 'Some', notes: 'I will bring a tandem.', tools: 'yes',
};

export const tasks: Task[] = [
	{
		name: 'open-app',
		prompt: 'Open the calculator.',
		async check(desktop) {
			const windows = await desktop.sh('xdotool search --onlyvisible --class galculator || true');
			return {pass: windows !== '', saw: windows === '' ? 'no calculator window' : 'calculator window'};
		},
		solution: [doubleClick(46, 40)],
	},
	{
		name: 'find-page',
		prompt: 'The browser is open on the website of a bike shop. Find the opening hours of the Oakdale store and leave that page on the screen.',
		async setup(desktop) {
			await openBrowser(desktop, '/');
		},
		async check(desktop) {
			const last = (await siteEvents(desktop)).findLast((event) => event.shown)?.shown ?? 'nothing';
			return {pass: last === '/stores/oakdale/hours', saw: last};
		},
		solution: [click(355, 100), {action: 'scroll', coordinate: [732, 500], text: 'down:5000'}, click(446, 89), click(560, 210)],
	},
	{
		name: 'fill-form',
		prompt: `The browser is open on a sign-up form for a workshop. Fill it in and send it. Name: ${signup.name}. Email: ${signup.email}. Workshop: ${signup.workshop}. Experience: ${signup.experience}. They want to say "${signup.notes}" and need to borrow tools. They don't want the newsletter.`,
		async setup(desktop) {
			await openBrowser(desktop, '/workshops/signup');
		},
		async check(desktop) {
			const sent = (await siteEvents(desktop)).map((event) => event.sent).filter((form) => form !== undefined);
			return {pass: sent.length === 1 && isDeepStrictEqual(sent[0], signup), saw: JSON.stringify(sent)};
		},
		solution: [
			click(571, 230), type(signup.name), click(571, 299), type(signup.email), click(563, 367), type('Gear'), key('Return'), click(413, 456), click(571, 570), type(signup.notes), click(412, 623), click(412, 645), click(451, 698),
		],
	},
	{
		name: 'change-setting',
		prompt: 'In the text editor, turn on line numbers and set the tab width to 3.',
		async setup(desktop) {
			await desktop.open('printf "def total(items):\\n\\treturn sum(items)\\n" > ~/total.py && mousepad ~/total.py', '--class mousepad');
		},
		async check(desktop) {
			const saw = await desktop.sh('for key in show-line-numbers tab-width; do gsettings get org.xfce.mousepad.preferences.view $key; done | xargs');
			return {pass: /^true (uint32 )?3$/.test(saw), saw};
		},
		solution: [click(612, 243), click(650, 301), click(662, 243), click(673, 300), click(879, 320)],
	},
	{
		name: 'move-files',
		prompt: 'The Inbox folder is open. Move the two March invoices into the Invoices folder and leave everything else where it is.',
		async setup(desktop) {
			await desktop.open('mkdir -p ~/Inbox/Invoices && cd ~/Inbox && touch agenda-march.txt invoice-february-1.txt invoice-march-1.txt invoice-march-2.txt invoice-may-1.txt photo-march.txt receipt-march.txt && pcmanfm ~/Inbox', '--name ^Inbox$');
		},
		async check(desktop) {
			const saw = await desktop.sh('cd ~/Inbox && find . -type f | sort | xargs');
			return {pass: saw === './Invoices/invoice-march-1.txt ./Invoices/invoice-march-2.txt ./agenda-march.txt ./invoice-february-1.txt ./invoice-may-1.txt ./photo-march.txt ./receipt-march.txt', saw};
		},
		solution: [
			click(901, 320), key('ctrl+x'), doubleClick(648, 320), key('ctrl+v'), key('alt+Left'), click(901, 320), key('ctrl+x'), doubleClick(648, 320), key('ctrl+v'),
		],
	},
];
