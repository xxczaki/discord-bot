import type { GuildQueue } from 'discord-player';

/*
	`queue.node.skip()` only does a soft `audioPlayer.stop()`, which is a no-op
	while the player is buffering or paused. Combined with the DSP pipeline being
	destroyed in the same call, the resource stays stuck in buffering forever and
	the next track never starts. Forcing the stop moves the player to idle,
	which emits `finish` and advances the queue.
*/
export default function skipTrack(queue: GuildQueue): boolean {
	const skipped = queue.node.skip();

	if (skipped) {
		queue.dispatcher?.audioPlayer.stop(true);
	}

	return skipped;
}
