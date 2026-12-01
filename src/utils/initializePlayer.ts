import { createReadStream, createWriteStream } from 'node:fs';
import { rename, stat, unlink } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { SoundCloudExtractor } from '@discord-player/extractor';
import type { Client } from 'discord.js';
import {
	type BaseExtractor,
	InterceptedStream,
	onBeforeCreateStream,
	onStreamExtracted,
	Player,
	type Track,
} from 'discord-player';
import { YoutubeSabrExtractor } from 'discord-player-googlevideo';
import { SpotifyExtractor } from 'discord-player-spotify';
import { YOUTUBE_ENABLED } from '../constants/sourceConfig.ts';
import defineCustomFilters from './defineCustomFilters.ts';
import hasStreamError from './hasStreamError.ts';
import logger from './logger.ts';
import {
	OpusCacheManager,
	PARTIAL_CACHE_FILE_SUFFIX,
} from './OpusCacheManager.ts';
import { RedisQueryCache } from './RedisQueryCache.ts';
import redis from './redis.ts';

const MIN_CACHE_FILE_SIZE_BYTES = 1024;

/*
	YouTube streams Opus audio at ~128-136 kbps (~17 KB/s).
	We use this to estimate expected file size from track duration
	and detect corrupted cache files (e.g., from interrupted downloads).
*/
const EXPECTED_BYTES_PER_SECOND = 17_000;
const MIN_CACHE_SIZE_RATIO = 0.85;

let initializedPlayer: Player;

const activeWrites = new Set<string>();
const sourceStreamsByTrackId = new Map<string, Set<Readable>>();
const opusCacheManager = OpusCacheManager.initialize();

defineCustomFilters();

function registerSourceStream(track: Track, stream: Readable) {
	const streams = sourceStreamsByTrackId.get(track.id) ?? new Set<Readable>();

	streams.add(stream);
	sourceStreamsByTrackId.set(track.id, streams);
}

function destroySourceStreams(track: Track | null | undefined) {
	if (!track) {
		return;
	}

	const streams = sourceStreamsByTrackId.get(track.id);

	if (!streams) {
		return;
	}

	sourceStreamsByTrackId.delete(track.id);

	for (const stream of streams) {
		if (!stream.destroyed) {
			stream.destroy();
		}
	}
}

export default async function getInitializedPlayer(client: Client<boolean>) {
	if (!initializedPlayer) {
		initializedPlayer = new Player(client, {
			queryCache: new RedisQueryCache(redis),
		});

		await opusCacheManager.scan();

		/*
			A skipped track's source stream is never destroyed by discord-player,
			which leaks file descriptors, extractor connections and `.part` cache writes.
		*/
		initializedPlayer.events.on('playerFinish', (_queue, track) => {
			destroySourceStreams(track);
		});
		initializedPlayer.events.on('playerError', (_queue, _error, track) => {
			destroySourceStreams(track);
		});
		initializedPlayer.events.on('queueDelete', (queue) => {
			destroySourceStreams(queue.currentTrack);
		});

		/*
			See:
			- https://github.com/Androz2091/discord-player/discussions/1962
			- https://github.com/Androz2091/discord-player/discussions/1985
		*/
		onBeforeCreateStream(async (track) => {
			const durationSeconds = Math.round(track.durationMS / 1000);
			const matchedEntry = opusCacheManager.findMatch(
				track.cleanTitle,
				track.author,
				durationSeconds,
			);

			if (!matchedEntry) {
				return null;
			}

			const filePath = opusCacheManager.getFilePath(matchedEntry.filename);

			/* v8 ignore start */
			if (activeWrites.has(filePath)) {
				return null;
			}
			/* v8 ignore stop */

			try {
				const stats = await stat(filePath);

				if (stats.size < MIN_CACHE_FILE_SIZE_BYTES) {
					logger.warn(
						{
							filePath,
							size: stats.size,
						},
						'Deleting undersized cache file',
					);

					void opusCacheManager.deleteEntry(matchedEntry.filename);

					return null;
				}

				const audioDurationMS =
					(await opusCacheManager.getAudioDurationMS(matchedEntry.filename)) ??
					track.durationMS;

				if (audioDurationMS > 0) {
					const expectedSize =
						(audioDurationMS / 1000) * EXPECTED_BYTES_PER_SECOND;
					const minValidSize = expectedSize * MIN_CACHE_SIZE_RATIO;

					if (stats.size < minValidSize) {
						logger.warn(
							{
								filePath,
								actualSize: stats.size,
								expectedSize: Math.round(expectedSize),
								durationMS: track.durationMS,
								audioDurationMS,
							},
							'Deleting corrupted cache file',
						);

						void opusCacheManager.deleteEntry(matchedEntry.filename);

						track.setMetadata({
							...(track.metadata ?? {}),
							cacheInvalidated: true,
						});

						return null;
					}
				}

				track.setMetadata({
					...(track.metadata ?? {}),
					isFromCache: true,
					cacheFilename: matchedEntry.filename,
				});

				const cacheStream = createReadStream(filePath);

				registerSourceStream(track, cacheStream);

				return cacheStream;
			} catch {
				return null;
			}
		});

		onStreamExtracted(async (stream, track) => {
			if (typeof stream === 'string') {
				return stream;
			}

			const isReadable = stream instanceof Readable;
			const readable = isReadable ? stream : stream.stream;

			registerSourceStream(track, readable);

			if (
				track.metadata &&
				typeof track.metadata === 'object' &&
				'isFromCache' in track.metadata &&
				track.metadata.isFromCache
			) {
				if (isReadable) {
					return readable;
				}

				return stream;
			}

			const interceptor = new InterceptedStream();

			const trackMetadata = {
				title: track.cleanTitle,
				author: track.author,
				durationMS: track.durationMS,
			};
			const filename = opusCacheManager.generateFilename(trackMetadata);
			const filePath = opusCacheManager.getFilePath(filename);

			track.setMetadata({
				...(track.metadata ?? {}),
				cacheFilename: filename,
			});

			const partialFilePath = `${filePath}${PARTIAL_CACHE_FILE_SUFFIX}`;

			try {
				activeWrites.add(filePath);

				const writeStream = createWriteStream(partialFilePath);

				let cleanedUp = false;
				let streamEndedNormally = false;

				const cleanup = () => {
					if (cleanedUp) return;
					cleanedUp = true;

					interceptor.interceptors.delete(writeStream);

					/* v8 ignore start */
					if (!writeStream.destroyed) {
						writeStream.destroy();
					}
					/* v8 ignore stop */

					activeWrites.delete(filePath);
					void unlink(partialFilePath).catch(() => {});
				};

				const commit = async () => {
					try {
						await rename(partialFilePath, filePath);
						await opusCacheManager.setAudioDurationMS(
							filename,
							track.bridgedTrack?.durationMS || trackMetadata.durationMS,
						);

						opusCacheManager.addEntry({
							filename,
							title: trackMetadata.title,
							author: trackMetadata.author,
							durationSeconds: Math.round(trackMetadata.durationMS / 1000),
						});
					} catch (error) {
						logger.error(error, 'Failed to commit Opus cache file');
						void unlink(partialFilePath).catch(() => {});
					} finally {
						activeWrites.delete(filePath);
					}
				};

				writeStream.on('error', (error) => {
					logger.error(error, 'Opus cache write stream error');
					cleanup();
				});

				writeStream.on('close', () => {
					if (cleanedUp) return;

					if (!streamEndedNormally || hasStreamError(track)) {
						cleanup();
						return;
					}

					void commit();
				});

				readable.on('error', () => {
					cleanup();
				});

				readable.on('end', () => {
					streamEndedNormally = true;
					interceptor.interceptors.delete(writeStream);
					writeStream.end();
				});

				readable.on('close', () => {
					if (
						!streamEndedNormally &&
						!cleanedUp &&
						activeWrites.has(filePath)
					) {
						cleanup();
					}
				});

				interceptor.interceptors.add(writeStream);

				if (isReadable) {
					return readable.pipe(interceptor);
				}

				return {
					stream: readable.pipe(interceptor),
					$fmt: stream.$fmt,
				};
			} catch (error) {
				activeWrites.delete(filePath);

				logger.error(error, 'Failed to create opus cache write stream');

				if (isReadable) {
					return readable;
				}

				return stream;
			}
		});

		/* v8 ignore start */
		if (YOUTUBE_ENABLED) {
			await initializedPlayer.extractors.register(YoutubeSabrExtractor, {});
		} else {
			await initializedPlayer.extractors.register(
				SoundCloudExtractor as unknown as typeof BaseExtractor,
				{},
			);
		}

		await initializedPlayer.extractors.register(SpotifyExtractor, {
			market: process.env.SPOTIFY_MARKET ?? 'DE',
		});

		if (YOUTUBE_ENABLED) {
			await initializedPlayer.extractors.loadMulti([
				YoutubeSabrExtractor,
				SpotifyExtractor,
			]);
		} else {
			await initializedPlayer.extractors.loadMulti([
				SpotifyExtractor,
				SoundCloudExtractor as unknown as typeof BaseExtractor,
			]);
		}
		/* v8 ignore stop */
	}

	return initializedPlayer;
}
