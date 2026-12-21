/** A repeatable stand-in for Math.random, so every run and report comes out in the same order. */
export function seeded(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 48_271) % 2_147_483_647;
		return state / 2_147_483_647;
	};
}
