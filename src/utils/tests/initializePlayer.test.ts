import { createReadStream, createWriteStream } from 'node:fs';
import { rename, stat, unlink } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { Client } from 'discord.js';
import {
	InterceptedStream,
	onBeforeCreateStream,
	onStreamExtracted,
	Player,
} from 'discord-player';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import getInitializedPlayer from '../initializePlayer.ts';
import { RedisQueryCache } from '../RedisQueryCache.ts';

interface MockTrack {
	id?: string;
	url: string;
	title: string;
	cleanTitle: string;
	author: string;
	durationMS: number;
	metadata?: Record<string, unknown>;
	bridgedTrack?: { metadata?: Record<string, unknown>; durationMS?: number };
	setMetadata: ReturnType<typeof vi.fn>;
}

interface MockWriteStream {
	on: ReturnType<typeof vi.fn>;
	destroy: ReturnType<typeof vi.fn>;
	end: ReturnType<typeof vi.fn>;
	destroyed: boolean;
}

interface MockInterceptor {
	interceptors: {
		add: ReturnType<typeof vi.fn>;
		delete: ReturnType<typeof vi.fn>;
	};
}

type TrackCallback = (
	track: MockTrack,
) => Promise<NodeJS.ReadableStream | null>;
type StreamCallback = (
	stream: string | Readable | { stream: Readable; $fmt: string },
	track: MockTrack,
) => Promise<string | Readable | { stream: string; $fmt: string }>;

type PlayerEventHandler = (...args: unknown[]) => void;

const playerEventHandlers = new Map<string, PlayerEventHandler>();

let onBeforeCreateStreamCallback: TrackCallback | null;
let onStreamExtractedCallback: StreamCallback | null;

vi.mock('discord.js', () => ({
	Client: vi.fn(function () {
		return { intents: [] };
	}),
}));

vi.mock('discord-player', () => ({
	Player: vi.fn(function () {
		return {
			events: {
				on: vi.fn((name: string, handler: PlayerEventHandler) => {
					playerEventHandlers.set(name, handler);
				}),
			},
			extractors: {
				register: vi.fn().mockResolvedValue(undefined),
				loadMulti: vi.fn().mockResolvedValue(undefined),
			},
		};
	}),
	onBeforeCreateStream: vi.fn((callback: TrackCallback) => {
		onBeforeCreateStreamCallback = callback;
	}),
	onStreamExtracted: vi.fn((callback: StreamCallback) => {
		onStreamExtractedCallback = callback;
	}),
	InterceptedStream: vi.fn(function (this: {
		interceptors: {
			add: ReturnType<typeof vi.fn>;
			delete: ReturnType<typeof vi.fn>;
		};
	}) {
		this.interceptors = {
			add: vi.fn(),
			delete: vi.fn(),
		};
		return this;
	}),
	AudioFilters: {
		defineBulk: vi.fn(),
	},
}));

vi.mock('@discord-player/extractor', () => ({
	SoundCloudExtractor: vi.fn(),
}));

vi.mock('discord-player-googlevideo', () => ({
	YoutubeSabrExtractor: vi.fn(),
}));

vi.mock('discord-player-spotify', () => ({
	SpotifyExtractor: vi.fn(),
}));

vi.mock('node:fs', () => ({
	createReadStream: vi.fn(),
	createWriteStream: vi.fn(function () {
		return {
			on: vi.fn(),
		};
	}),
	existsSync: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
	stat: vi.fn(),
	readdir: vi.fn().mockResolvedValue([]),
	rename: vi.fn().mockResolvedValue(undefined),
	unlink: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../RedisQueryCache', () => ({
	RedisQueryCache: vi.fn(),
}));

vi.mock('../defineCustomFilters', () => ({
	default: vi.fn(),
}));

const mockOpusCacheManagerInstance = vi.hoisted(() => ({
	findMatch: vi.fn().mockReturnValue(null),
	getFilePath: vi
		.fn()
		.mockReturnValue('/mock/cache/path/test_track_artist_180.opus'),
	generateFilename: vi.fn().mockReturnValue('test_track_artist_180.opus'),
	addEntry: vi.fn(),
	deleteEntry: vi.fn().mockResolvedValue(undefined),
	scan: vi.fn().mockResolvedValue(undefined),
	getAudioDurationMS: vi.fn().mockResolvedValue(null),
	setAudioDurationMS: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../OpusCacheManager', () => ({
	PARTIAL_CACHE_FILE_SUFFIX: '.part',
	OpusCacheManager: {
		initialize: vi.fn(() => mockOpusCacheManagerInstance),
		getInstance: vi.fn(() => mockOpusCacheManagerInstance),
	},
}));

let mockClient: Client;

beforeEach(async () => {
	vi.clearAllMocks();
	mockClient = new Client({ intents: [] });

	mockOpusCacheManagerInstance.findMatch.mockReturnValue(null);
	mockOpusCacheManagerInstance.getFilePath.mockReturnValue(
		'/mock/cache/path/test_track_artist_180.opus',
	);
	mockOpusCacheManagerInstance.getAudioDurationMS.mockResolvedValue(null);
});

describe('Player initialization', () => {
	it('should create a new player instance with Redis query cache', async () => {
		const player = await getInitializedPlayer(mockClient);

		expect(Player).toHaveBeenCalledWith(mockClient, {
			queryCache: expect.any(RedisQueryCache),
		});
		expect(player).toBeDefined();
		expect(onBeforeCreateStream).toHaveBeenCalledWith(expect.any(Function));
		expect(onStreamExtracted).toHaveBeenCalledWith(expect.any(Function));
	});

	it('should return existing player instance if already initialized', async () => {
		const player1 = await getInitializedPlayer(mockClient);
		vi.clearAllMocks();
		const player2 = await getInitializedPlayer(mockClient);

		expect(Player).not.toHaveBeenCalled();
		expect(player1).toBe(player2);
	});
});

describe('onBeforeCreateStream callback', () => {
	it('should handle cache hit with valid file', async () => {
		const mockStat = vi.mocked(stat);
		const mockCreateReadStream = vi.mocked(createReadStream);
		const mockReadStream = { pipe: vi.fn() };

		mockOpusCacheManagerInstance.findMatch.mockReturnValue({
			filename: 'test_track_artist_180.opus',
			title: 'test track artist',
			author: '',
			durationSeconds: 180,
		});
		mockOpusCacheManagerInstance.getFilePath.mockReturnValue(
			'/mock/cache/path/test_track_artist_180.opus',
		);

		mockStat.mockResolvedValue({
			size: 3_100_000,
			mtime: new Date(Date.now() - 10000),
		} as unknown as import('fs').Stats);
		mockCreateReadStream.mockReturnValue(
			mockReadStream as unknown as import('fs').ReadStream,
		);

		await getInitializedPlayer(mockClient);

		expect(onBeforeCreateStreamCallback).toBeDefined();

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			metadata: {},
			setMetadata: vi.fn(),
		};

		const result = await onBeforeCreateStreamCallback?.(mockTrack);

		expect(mockOpusCacheManagerInstance.findMatch).toHaveBeenCalledWith(
			'Test Track',
			'Artist',
			180,
		);
		expect(mockStat).toHaveBeenCalledWith(
			'/mock/cache/path/test_track_artist_180.opus',
		);
		expect(mockTrack.setMetadata).toHaveBeenCalledWith({
			isFromCache: true,
			cacheFilename: 'test_track_artist_180.opus',
		});
		expect(result).toBe(mockReadStream);
	});

	it('should return null when no cache match found', async () => {
		mockOpusCacheManagerInstance.findMatch.mockReturnValue(null);

		await getInitializedPlayer(mockClient);

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Unknown Track',
			cleanTitle: 'Unknown Track',
			author: 'Unknown Artist',
			durationMS: 180000,
			metadata: {},
			setMetadata: vi.fn(),
		};

		const result = await onBeforeCreateStreamCallback?.(mockTrack);

		expect(result).toBeNull();
		expect(mockTrack.setMetadata).not.toHaveBeenCalled();
	});

	it('should return null and delete when file is too small', async () => {
		const mockStat = vi.mocked(stat);

		mockOpusCacheManagerInstance.findMatch.mockReturnValue({
			filename: 'test_track_180.opus',
			title: 'test track',
			author: '',
			durationSeconds: 180,
		});

		mockStat.mockResolvedValue({
			size: 512,
			mtime: new Date(Date.now() - 10000),
		} as unknown as import('fs').Stats);

		await getInitializedPlayer(mockClient);

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			metadata: {},
			setMetadata: vi.fn(),
		};

		const result = await onBeforeCreateStreamCallback?.(mockTrack);

		expect(result).toBeNull();
	});

	it('should return null and delete when file is incomplete based on duration', async () => {
		const mockStat = vi.mocked(stat);

		mockOpusCacheManagerInstance.findMatch.mockReturnValue({
			filename: 'test_track_300.opus',
			title: 'test track',
			author: '',
			durationSeconds: 300,
		});

		mockStat.mockResolvedValue({
			size: 2_000_000,
			mtime: new Date(Date.now() - 10000),
		} as unknown as import('fs').Stats);

		await getInitializedPlayer(mockClient);

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 300_000,
			metadata: {},
			setMetadata: vi.fn(),
		};

		const result = await onBeforeCreateStreamCallback?.(mockTrack);

		expect(result).toBeNull();
		expect(mockOpusCacheManagerInstance.deleteEntry).toHaveBeenCalledWith(
			'test_track_300.opus',
		);
		expect(mockTrack.setMetadata).toHaveBeenCalledWith({
			cacheInvalidated: true,
		});
	});

	it('should keep a bridged file whose video is shorter than the track', async () => {
		const mockStat = vi.mocked(stat);
		const mockCreateReadStream = vi.mocked(createReadStream);
		const mockReadStream = { pipe: vi.fn() };

		mockOpusCacheManagerInstance.findMatch.mockReturnValue({
			filename: 'dni_ktorych_nie_znamy_marek_grechuta_295.opus',
			title: 'dni ktorych nie znamy marek grechuta',
			author: '',
			durationSeconds: 295,
		});
		mockOpusCacheManagerInstance.getAudioDurationMS.mockResolvedValue(205_000);

		mockStat.mockResolvedValue({
			size: 3_319_401,
			mtime: new Date(Date.now() - 10000),
		} as unknown as import('fs').Stats);
		mockCreateReadStream.mockReturnValue(
			mockReadStream as unknown as import('fs').ReadStream,
		);

		await getInitializedPlayer(mockClient);

		const mockTrack: MockTrack = {
			url: 'https://open.spotify.com/track/example',
			title: 'Dni, których nie znamy',
			cleanTitle: 'Dni, których nie znamy',
			author: 'Marek Grechuta',
			durationMS: 295_000,
			metadata: {},
			setMetadata: vi.fn(),
		};

		const result = await onBeforeCreateStreamCallback?.(mockTrack);

		expect(
			mockOpusCacheManagerInstance.getAudioDurationMS,
		).toHaveBeenCalledWith('dni_ktorych_nie_znamy_marek_grechuta_295.opus');
		expect(mockOpusCacheManagerInstance.deleteEntry).not.toHaveBeenCalled();
		expect(mockTrack.setMetadata).toHaveBeenCalledWith({
			isFromCache: true,
			cacheFilename: 'dni_ktorych_nie_znamy_marek_grechuta_295.opus',
		});
		expect(result).toBe(mockReadStream);
	});

	it('should delete a truncated file based on the stored audio duration', async () => {
		const mockStat = vi.mocked(stat);

		mockOpusCacheManagerInstance.findMatch.mockReturnValue({
			filename: 'dni_ktorych_nie_znamy_marek_grechuta_295.opus',
			title: 'dni ktorych nie znamy marek grechuta',
			author: '',
			durationSeconds: 295,
		});
		mockOpusCacheManagerInstance.getAudioDurationMS.mockResolvedValue(205_000);

		mockStat.mockResolvedValue({
			size: 1_500_000,
			mtime: new Date(Date.now() - 10000),
		} as unknown as import('fs').Stats);

		await getInitializedPlayer(mockClient);

		const mockTrack: MockTrack = {
			url: 'https://open.spotify.com/track/example',
			title: 'Dni, których nie znamy',
			cleanTitle: 'Dni, których nie znamy',
			author: 'Marek Grechuta',
			durationMS: 295_000,
			metadata: {},
			setMetadata: vi.fn(),
		};

		const result = await onBeforeCreateStreamCallback?.(mockTrack);

		expect(result).toBeNull();
		expect(mockOpusCacheManagerInstance.deleteEntry).toHaveBeenCalledWith(
			'dni_ktorych_nie_znamy_marek_grechuta_295.opus',
		);
		expect(mockTrack.setMetadata).toHaveBeenCalledWith({
			cacheInvalidated: true,
		});
	});

	it('should skip duration check when `durationMS` is 0', async () => {
		const mockStat = vi.mocked(stat);
		const mockCreateReadStream = vi.mocked(createReadStream);
		const mockReadStream = { pipe: vi.fn() };

		mockOpusCacheManagerInstance.findMatch.mockReturnValue({
			filename: 'live_stream.opus',
			title: 'live stream',
			author: '',
			durationSeconds: null,
		});

		mockStat.mockResolvedValue({
			size: 2048,
			mtime: new Date(Date.now() - 10000),
		} as unknown as import('fs').Stats);
		mockCreateReadStream.mockReturnValue(
			mockReadStream as unknown as import('fs').ReadStream,
		);

		await getInitializedPlayer(mockClient);

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Live Stream',
			cleanTitle: 'Live Stream',
			author: 'Streamer',
			durationMS: 0,
			metadata: {},
			setMetadata: vi.fn(),
		};

		const result = await onBeforeCreateStreamCallback?.(mockTrack);

		expect(mockTrack.setMetadata).toHaveBeenCalledWith({
			isFromCache: true,
			cacheFilename: 'live_stream.opus',
		});
		expect(result).toBe(mockReadStream);
	});

	it('should return null on file stat error', async () => {
		const mockStat = vi.mocked(stat);

		mockOpusCacheManagerInstance.findMatch.mockReturnValue({
			filename: 'test_track_180.opus',
			title: 'test track',
			author: '',
			durationSeconds: 180,
		});

		mockStat.mockRejectedValue(new Error('File not found'));

		await getInitializedPlayer(mockClient);

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			metadata: {},
			setMetadata: vi.fn(),
		};

		const result = await onBeforeCreateStreamCallback?.(mockTrack);

		expect(result).toBeNull();
	});

	it('should preserve existing metadata when adding cache flag', async () => {
		const mockStat = vi.mocked(stat);
		const mockCreateReadStream = vi.mocked(createReadStream);
		const mockReadStream = { pipe: vi.fn() };

		mockOpusCacheManagerInstance.findMatch.mockReturnValue({
			filename: 'test_track_180.opus',
			title: 'test track',
			author: '',
			durationSeconds: 180,
		});

		mockStat.mockResolvedValue({
			size: 3_100_000,
			mtime: new Date(Date.now() - 10000),
		} as unknown as import('fs').Stats);
		mockCreateReadStream.mockReturnValue(
			mockReadStream as unknown as import('fs').ReadStream,
		);

		await getInitializedPlayer(mockClient);

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			metadata: { existingKey: 'value' },
			setMetadata: vi.fn(),
		};

		await onBeforeCreateStreamCallback?.(mockTrack);

		expect(mockTrack.setMetadata).toHaveBeenCalledWith({
			existingKey: 'value',
			isFromCache: true,
			cacheFilename: 'test_track_180.opus',
		});
	});
});

describe('onStreamExtracted callback', () => {
	it('should handle string stream passthrough', async () => {
		await getInitializedPlayer(mockClient);

		expect(onStreamExtractedCallback).toBeDefined();

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};
		const result = await onStreamExtractedCallback?.(
			'string-stream',
			mockTrack,
		);

		expect(result).toBe('string-stream');
	});

	it('should handle Readable stream with caching', async () => {
		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};
		const mockInterceptor: MockInterceptor = {
			interceptors: { add: vi.fn(), delete: vi.fn() },
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);
		vi.mocked(
			InterceptedStream as unknown as ReturnType<typeof vi.fn>,
		).mockImplementation(function () {
			return mockInterceptor as unknown as InstanceType<
				typeof InterceptedStream
			>;
		});

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();

		mockReadable.pipe = vi.fn().mockReturnValue('piped-result');
		mockReadable.on = vi.fn();

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};
		const result = await onStreamExtractedCallback?.(mockReadable, mockTrack);

		expect(createWriteStream).toHaveBeenCalledWith(
			'/mock/cache/path/test_track_artist_180.opus.part',
		);
		expect(mockInterceptor.interceptors.add).toHaveBeenCalledWith(
			mockWriteStream,
		);
		expect(mockReadable.pipe).toHaveBeenCalledWith(mockInterceptor);
		expect(result).toBe('piped-result');
	});

	it('should handle non-Readable stream with caching', async () => {
		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};
		const mockInterceptor: MockInterceptor = {
			interceptors: { add: vi.fn(), delete: vi.fn() },
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);
		vi.mocked(
			InterceptedStream as unknown as ReturnType<typeof vi.fn>,
		).mockImplementation(function () {
			return mockInterceptor as unknown as InstanceType<
				typeof InterceptedStream
			>;
		});

		await getInitializedPlayer(mockClient);

		const mockStream = new Readable();

		mockStream.pipe = vi.fn().mockReturnValue('piped-result');
		mockStream.on = vi.fn();

		const streamObj = {
			stream: mockStream,
			$fmt: 'opus',
		};

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};
		const result = await onStreamExtractedCallback?.(streamObj, mockTrack);

		expect(result).toEqual({
			stream: 'piped-result',
			$fmt: 'opus',
		});
	});

	it('should trigger cleanup on writeStream error', async () => {
		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();

		mockReadable.pipe = vi.fn();
		mockReadable.on = vi.fn();

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		await onStreamExtractedCallback?.(mockReadable, mockTrack);

		const errorCallback = mockWriteStream.on.mock.calls.find(
			(call: unknown[]) => call[0] === 'error',
		)?.[1] as ((error: Error) => Promise<void>) | undefined;

		expect(errorCallback).toBeDefined();

		if (errorCallback) {
			await errorCallback(new Error('Write error'));
		}

		expect(errorCallback).toBeDefined();
	});

	it('should trigger cleanup on readable error', async () => {
		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();

		mockReadable.pipe = vi.fn();

		const mockOn = vi.fn();

		mockReadable.on = mockOn;

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		await onStreamExtractedCallback?.(mockReadable, mockTrack);

		const errorCallback = mockOn.mock.calls.find(
			(call: unknown[]) => call[0] === 'error',
		)?.[1] as (() => Promise<void>) | undefined;

		expect(errorCallback).toBeDefined();

		if (errorCallback) {
			await errorCallback();
		}

		expect(errorCallback).toBeDefined();
	});

	it('should fallback on createWriteStream error', async () => {
		vi.mocked(createWriteStream).mockImplementation(() => {
			throw new Error('Cannot create write stream');
		});

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();
		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		const result = await onStreamExtractedCallback?.(mockReadable, mockTrack);

		expect(result).toBe(mockReadable);
	});

	it('should trigger cleanup on readable close when active write exists', async () => {
		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();

		mockReadable.pipe = vi.fn();

		const mockOn = vi.fn();

		mockReadable.on = mockOn;

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		await onStreamExtractedCallback?.(mockReadable, mockTrack);

		const closeCallback = mockOn.mock.calls.find(
			(call: unknown[]) => call[0] === 'close',
		)?.[1] as (() => void) | undefined;

		expect(closeCallback).toBeDefined();

		if (closeCallback) {
			closeCallback();
		}

		expect(closeCallback).toBeDefined();
	});

	it('should discard the partial file when writeStream closes before the source ended', async () => {
		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();

		mockReadable.pipe = vi.fn();
		mockReadable.on = vi.fn();

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		await onStreamExtractedCallback?.(mockReadable, mockTrack);

		const closeCallback = mockWriteStream.on.mock.calls.find(
			(call: unknown[]) => call[0] === 'close',
		)?.[1] as (() => void) | undefined;

		expect(closeCallback).toBeDefined();

		if (closeCallback) {
			closeCallback();
		}

		expect(mockOpusCacheManagerInstance.addEntry).not.toHaveBeenCalled();
		expect(rename).not.toHaveBeenCalled();
		expect(unlink).toHaveBeenCalledWith(
			'/mock/cache/path/test_track_artist_180.opus.part',
		);
	});

	it('should fallback on createWriteStream error for non-Readable stream', async () => {
		vi.mocked(createWriteStream).mockImplementation(() => {
			throw new Error('Cannot create write stream');
		});

		await getInitializedPlayer(mockClient);

		const mockStream = new Readable();

		const streamObj = {
			stream: mockStream,
			$fmt: 'opus',
		};

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		const result = await onStreamExtractedCallback?.(streamObj, mockTrack);

		expect(result).toBe(streamObj);
	});

	it('should return non-Readable stream as-is when `isFromCache` is true', async () => {
		await getInitializedPlayer(mockClient);

		const mockStream = new Readable();
		mockStream.pipe = vi.fn();
		mockStream.on = vi.fn();

		const streamObj = {
			stream: mockStream,
			$fmt: 'opus',
		};

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			metadata: { isFromCache: true },
			setMetadata: vi.fn(),
		};

		const result = await onStreamExtractedCallback?.(streamObj, mockTrack);

		expect(result).toBe(streamObj);
	});

	it('should return Readable stream as-is when `isFromCache` is true', async () => {
		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();
		mockReadable.pipe = vi.fn();
		mockReadable.on = vi.fn();

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			metadata: { isFromCache: true },
			setMetadata: vi.fn(),
		};

		const result = await onStreamExtractedCallback?.(mockReadable, mockTrack);

		expect(result).toBe(mockReadable);
	});

	it('should return Readable stream as-is when existing cache entry found', async () => {
		mockOpusCacheManagerInstance.findMatch.mockReturnValue({
			filename: 'existing_entry.opus',
			title: 'existing track',
			author: '',
			durationSeconds: 180,
		});

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();
		mockReadable.pipe = vi.fn();
		mockReadable.on = vi.fn();

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		const result = await onStreamExtractedCallback?.(mockReadable, mockTrack);

		expect(result).toBe(mockReadable);
	});

	it('should return non-Readable stream as-is when existing cache entry found', async () => {
		mockOpusCacheManagerInstance.findMatch.mockReturnValue({
			filename: 'existing_entry.opus',
			title: 'existing track',
			author: '',
			durationSeconds: 180,
		});

		await getInitializedPlayer(mockClient);

		const mockStream = new Readable();
		mockStream.pipe = vi.fn();
		mockStream.on = vi.fn();

		const streamObj = {
			stream: mockStream,
			$fmt: 'opus',
		};

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		const result = await onStreamExtractedCallback?.(streamObj, mockTrack);

		expect(result).toBe(streamObj);
	});

	it('should end writeStream and detach interceptor on readable end', async () => {
		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};
		const mockInterceptor: MockInterceptor = {
			interceptors: { add: vi.fn(), delete: vi.fn() },
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);
		vi.mocked(
			InterceptedStream as unknown as ReturnType<typeof vi.fn>,
		).mockImplementation(function () {
			return mockInterceptor as unknown as InstanceType<
				typeof InterceptedStream
			>;
		});

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();
		mockReadable.pipe = vi.fn();

		const mockOn = vi.fn();
		mockReadable.on = mockOn;

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		await onStreamExtractedCallback?.(mockReadable, mockTrack);

		const endCallback = mockOn.mock.calls.find(
			(call: unknown[]) => call[0] === 'end',
		)?.[1] as (() => void) | undefined;

		expect(endCallback).toBeDefined();

		if (endCallback) {
			endCallback();
		}

		expect(mockInterceptor.interceptors.delete).toHaveBeenCalledWith(
			mockWriteStream,
		);
		expect(mockWriteStream.end).toHaveBeenCalled();

		const closeCallback = mockOn.mock.calls.find(
			(call: unknown[]) => call[0] === 'close',
		)?.[1] as (() => void) | undefined;

		if (closeCallback) {
			closeCallback();
		}

		expect(mockOpusCacheManagerInstance.deleteEntry).not.toHaveBeenCalled();
	});

	it('should rename the partial file and index it after the source ended', async () => {
		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();
		mockReadable.pipe = vi.fn();

		const mockOn = vi.fn();
		mockReadable.on = mockOn;

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		await onStreamExtractedCallback?.(mockReadable, mockTrack);

		const endCallback = mockOn.mock.calls.find(
			(call: unknown[]) => call[0] === 'end',
		)?.[1] as (() => void) | undefined;
		const closeCallback = mockWriteStream.on.mock.calls.find(
			(call: unknown[]) => call[0] === 'close',
		)?.[1] as (() => void) | undefined;

		endCallback?.();
		closeCallback?.();

		await vi.waitFor(() => {
			expect(mockOpusCacheManagerInstance.addEntry).toHaveBeenCalledWith({
				filename: 'test_track_artist_180.opus',
				title: 'Test Track',
				author: 'Artist',
				durationSeconds: 180,
			});
		});
		expect(
			mockOpusCacheManagerInstance.setAudioDurationMS,
		).toHaveBeenCalledWith('test_track_artist_180.opus', 180000);
		expect(rename).toHaveBeenCalledWith(
			'/mock/cache/path/test_track_artist_180.opus.part',
			'/mock/cache/path/test_track_artist_180.opus',
		);
	});

	it('should store the bridged track duration when committing the file', async () => {
		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();
		mockReadable.pipe = vi.fn();

		const mockOn = vi.fn();
		mockReadable.on = mockOn;

		const mockTrack: MockTrack = {
			url: 'https://open.spotify.com/track/example',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			bridgedTrack: { durationMS: 150_000 },
			setMetadata: vi.fn(),
		};

		await onStreamExtractedCallback?.(mockReadable, mockTrack);

		const endCallback = mockOn.mock.calls.find(
			(call: unknown[]) => call[0] === 'end',
		)?.[1] as (() => void) | undefined;
		const closeCallback = mockWriteStream.on.mock.calls.find(
			(call: unknown[]) => call[0] === 'close',
		)?.[1] as (() => void) | undefined;

		endCallback?.();
		closeCallback?.();

		await vi.waitFor(() => {
			expect(mockOpusCacheManagerInstance.addEntry).toHaveBeenCalled();
		});
		expect(
			mockOpusCacheManagerInstance.setAudioDurationMS,
		).toHaveBeenCalledWith('test_track_artist_180.opus', 150_000);
	});

	it('should discard the partial file when the track has a `streamError`', async () => {
		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();
		mockReadable.pipe = vi.fn();

		const mockOn = vi.fn();
		mockReadable.on = mockOn;

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		await onStreamExtractedCallback?.(mockReadable, mockTrack);

		mockTrack.metadata = { streamError: new Error('SABR failed') };

		const endCallback = mockOn.mock.calls.find(
			(call: unknown[]) => call[0] === 'end',
		)?.[1] as (() => void) | undefined;
		const closeCallback = mockWriteStream.on.mock.calls.find(
			(call: unknown[]) => call[0] === 'close',
		)?.[1] as (() => void) | undefined;

		endCallback?.();
		closeCallback?.();

		expect(rename).not.toHaveBeenCalled();
		expect(mockOpusCacheManagerInstance.addEntry).not.toHaveBeenCalled();
		expect(unlink).toHaveBeenCalledWith(
			'/mock/cache/path/test_track_artist_180.opus.part',
		);
	});

	it('should discard the partial file when the bridged track has a `streamError`', async () => {
		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();
		mockReadable.pipe = vi.fn();

		const mockOn = vi.fn();
		mockReadable.on = mockOn;

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		await onStreamExtractedCallback?.(mockReadable, mockTrack);

		mockTrack.bridgedTrack = {
			metadata: { streamError: new Error('Stream stalled 3 times. Aborting') },
		};

		const endCallback = mockOn.mock.calls.find(
			(call: unknown[]) => call[0] === 'end',
		)?.[1] as (() => void) | undefined;
		const closeCallback = mockWriteStream.on.mock.calls.find(
			(call: unknown[]) => call[0] === 'close',
		)?.[1] as (() => void) | undefined;

		endCallback?.();
		closeCallback?.();

		expect(rename).not.toHaveBeenCalled();
		expect(mockOpusCacheManagerInstance.addEntry).not.toHaveBeenCalled();
		expect(unlink).toHaveBeenCalledWith(
			'/mock/cache/path/test_track_artist_180.opus.part',
		);
	});

	it('should not index the file when renaming the partial file fails', async () => {
		vi.mocked(rename).mockRejectedValueOnce(new Error('EXDEV'));

		const mockWriteStream: MockWriteStream = {
			on: vi.fn(),
			destroy: vi.fn(),
			end: vi.fn(),
			destroyed: false,
		};

		vi.mocked(createWriteStream).mockReturnValue(
			mockWriteStream as unknown as import('fs').WriteStream,
		);

		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable();
		mockReadable.pipe = vi.fn();

		const mockOn = vi.fn();
		mockReadable.on = mockOn;

		const mockTrack: MockTrack = {
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		await onStreamExtractedCallback?.(mockReadable, mockTrack);

		const endCallback = mockOn.mock.calls.find(
			(call: unknown[]) => call[0] === 'end',
		)?.[1] as (() => void) | undefined;
		const closeCallback = mockWriteStream.on.mock.calls.find(
			(call: unknown[]) => call[0] === 'close',
		)?.[1] as (() => void) | undefined;

		endCallback?.();
		closeCallback?.();

		await vi.waitFor(() => {
			expect(unlink).toHaveBeenCalledWith(
				'/mock/cache/path/test_track_artist_180.opus.part',
			);
		});
		expect(mockOpusCacheManagerInstance.addEntry).not.toHaveBeenCalled();
	});
});

describe('source stream cleanup', () => {
	it('should destroy the source stream when its track finishes', async () => {
		await getInitializedPlayer(mockClient);

		const mockReadable = new Readable({ read() {} });
		const mockTrack: MockTrack = {
			id: 'finished-track',
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Test Artist',
			durationMS: 180000,
			metadata: { isFromCache: true },
			setMetadata: vi.fn(),
		};

		await onStreamExtractedCallback?.(mockReadable, mockTrack);

		playerEventHandlers.get('playerFinish')?.({}, mockTrack);

		expect(mockReadable.destroyed).toBe(true);
	});

	it('should destroy the cached read stream of the current track when the queue is deleted', async () => {
		await getInitializedPlayer(mockClient);

		const mockReadStream = { destroyed: false, destroy: vi.fn() };
		vi.mocked(stat).mockResolvedValue({ size: 5_000_000 } as Awaited<
			ReturnType<typeof stat>
		>);
		vi.mocked(createReadStream).mockReturnValue(
			mockReadStream as unknown as ReturnType<typeof createReadStream>,
		);
		mockOpusCacheManagerInstance.findMatch.mockReturnValue({
			filename: 'test_track_artist_180.opus',
			title: 'test track artist',
			author: '',
			durationSeconds: 180,
		});

		const mockTrack: MockTrack = {
			id: 'deleted-queue-track',
			url: 'https://example.com/track',
			title: 'Test Track',
			cleanTitle: 'Test Track',
			author: 'Test Artist',
			durationMS: 180000,
			setMetadata: vi.fn(),
		};

		await onBeforeCreateStreamCallback?.(mockTrack);

		playerEventHandlers.get('queueDelete')?.({ currentTrack: mockTrack });

		expect(mockReadStream.destroy).toHaveBeenCalledTimes(1);
	});

	it('should ignore a finished track without registered streams', async () => {
		await getInitializedPlayer(mockClient);

		expect(() =>
			playerEventHandlers.get('playerError')?.({}, new Error('test'), {
				id: 'unknown-track',
			}),
		).not.toThrow();
		expect(() =>
			playerEventHandlers.get('queueDelete')?.({ currentTrack: null }),
		).not.toThrow();
	});
});
