import sharp from 'sharp';
import type {Desktop} from '../e2e/desktop.ts';

export type Screen = Pick<Desktop, 'sh'>;
export type Box = {left: number; top: number; right: number; bottom: number};
export type Window = Box & {id: number; title: string; active: boolean};

/** The screen's size, and how many screenshot pixels one of its pixels is. The same as `getSizeToApiScale` in `src/tools/computer.ts`. */
export async function screenSize(desktop: Screen): Promise<{width: number; height: number; scale: number}> {
	const [width, height] = (await desktop.sh('xdotool getdisplaygeometry')).split(' ').map(Number) as [number, number];
	return {width, height, scale: Math.min(1, 1568 / Math.max(width, height), Math.sqrt((1.15 * 1024 * 1024) / (width * height)))};
}

// "window <id> <x> <y> <width> <height> <frame: left right top bottom> <active or -> <title>", then "menu <x> <y> <width> <height>" for every open menu.
const listing = `
box() { xwininfo -id "$1" | awk '/Absolute upper-left X/{x=$4} /Absolute upper-left Y/{y=$4} /Width/{w=$2} /Height/{h=$2} END{print x, y, w, h}'; }
active=$(xdotool getactivewindow 2>/dev/null)
for id in $(xprop -root _NET_CLIENT_LIST_STACKING | grep -o '0x[0-9a-f]*'); do
	xprop -id "$id" _NET_WM_WINDOW_TYPE | grep -q DESKTOP && continue
	frame=$(xprop -id "$id" _NET_FRAME_EXTENTS | sed -n 's/.*= //; s/,//gp')
	echo "window $((id)) $(box "$id") \${frame:-0 0 0 0} $([ "$((id))" = "$active" ] && echo active || echo -) $(xdotool getwindowname "$id")"
done
for id in $(xdotool search --onlyvisible --maxdepth 1 --name '.*' 2>/dev/null); do
	xprop -id "$id" _NET_WM_WINDOW_TYPE | grep -qE 'MENU|COMBO' && echo "menu $(box "$id")"
done
true`;

/** Every open window with its frame, and every open menu, in screenshot pixels. */
export async function openWindows(desktop: Screen): Promise<{windows: Window[]; menus: Box[]}> {
	const {width, height, scale} = await screenSize(desktop);
	const box = (left: number, top: number, right: number, bottom: number): Box => ({
		left: Math.round(Math.max(0, left) * scale), top: Math.round(Math.max(0, top) * scale), right: Math.floor(Math.min(width, right) * scale), bottom: Math.floor(Math.min(height, bottom) * scale),
	});
	const lines = (await desktop.sh(listing)).split('\n').map((line) => line.split(' '));
	return {
		windows: lines.filter(([kind]) => kind === 'window').map(([, id, ...rest]) => {
			const [x, y, w, h, frameLeft, frameRight, frameTop, frameBottom] = rest.slice(0, 8).map(Number) as [number, number, number, number, number, number, number, number];
			return {
				id: Number(id), active: rest[8] === 'active', title: rest.slice(9).join(' '), ...box(x - frameLeft, y - frameTop, x + w + frameRight, y + h + frameBottom),
			};
		}),
		menus: lines.filter(([kind]) => kind === 'menu').map((line) => {
			const [x, y, w, h] = line.slice(1).map(Number) as [number, number, number, number];
			return box(x, y, x + w, y + h);
		}),
	};
}

/** Cut a base64 PNG down to one part of it. */
export async function crop(image: string, {left, top, right, bottom}: Box): Promise<string> {
	return (await sharp(Buffer.from(image, 'base64')).extract({
		left, top, width: right - left, height: bottom - top,
	}).png({quality: 80, compressionLevel: 9}).toBuffer()).toString('base64');
}
