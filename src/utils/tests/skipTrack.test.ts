import type { GuildQueue } from 'discord-player';
import { expect, it, vi } from 'vitest';
import skipTrack from '../skipTrack.ts';

function createMockQueue(skipResult: boolean) {
	const stop = vi.fn();
	const queue = {
		node: { skip: vi.fn().mockReturnValue(skipResult) },
		dispatcher: { audioPlayer: { stop } },
	} as unknown as GuildQueue;

	return { queue, stop };
}

it('should force stop the audio player after skipping', () => {
	const { queue, stop } = createMockQueue(true);

	expect(skipTrack(queue)).toBe(true);
	expect(queue.node.skip).toHaveBeenCalledTimes(1);
	expect(stop).toHaveBeenCalledWith(true);
});

it('should not touch the audio player when nothing was skipped', () => {
	const { queue, stop } = createMockQueue(false);

	expect(skipTrack(queue)).toBe(false);
	expect(stop).not.toHaveBeenCalled();
});

it('should handle a queue without a dispatcher', () => {
	const queue = {
		node: { skip: vi.fn().mockReturnValue(true) },
		dispatcher: null,
	} as unknown as GuildQueue;

	expect(skipTrack(queue)).toBe(true);
});
