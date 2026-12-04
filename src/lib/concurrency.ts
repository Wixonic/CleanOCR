export const runWithConcurrency = async <Item>(
	items: Item[],
	concurrency: number,
	worker: (item: Item) => Promise<void>
): Promise<void> => {
	let nextIndex = 0;
	const workerCount = Math.max(1, Math.min(concurrency, items.length));
	const errors: unknown[] = [];

	const runWorker = async (): Promise<void> => {
		while (true) {
			const currentIndex = nextIndex;
			nextIndex += 1;

			if (currentIndex >= items.length) return;

			const item = items[currentIndex];
			if (item === undefined) return;

			try {
				await worker(item);
			} catch (error) {
				errors.push(error);
				return;
			}
		}
	};

	await Promise.all(Array.from({ length: workerCount }, runWorker));

	if (errors.length > 0) throw errors[0];
};
