import { existsSync, mkdirSync } from 'node:fs';
import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { captureException } from '@sentry/node';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import getEnvironmentVariable from '../getEnvironmentVariable.ts';
import logger from '../logger.ts';
import { OpusCacheManager } from '../OpusCacheManager.ts';
import redis from '../redis.ts';

const MOCK_CACHE_DIRECTORY = '/mock/cache/directory';

vi.mock('node:fs/promises', () => ({
	readdir: vi.fn(),
	unlink: vi.fn(),
}));

vi.mock('node:fs', () => ({
	existsSync: vi.fn(),
	mkdirSync: vi.fn(),
}));

vi.mock('../getEnvironmentVariable', () => ({
	default: vi.fn().mockReturnValue('development'),
}));

const mockedReaddir = vi.mocked(readdir);
const mockedUnlink = vi.mocked(unlink);
const mockedExistsSync = vi.mocked(existsSync);
const mockedMkdirSync = vi.mocked(mkdirSync);
const mockedGetEnvironmentVariable = vi.mocked(getEnvironmentVariable);
const mockedCaptureException = vi.mocked(captureException);
const mockedLogger = vi.mocked(logger);
const mockedRedis = vi.mocked(redis);

const mockedDirname = join(process.cwd(), 'src', 'utils');

vi.stubGlobal('import.meta', { dirname: mockedDirname });

describe('OpusCacheManager', () => {
	let opusCacheManager: OpusCacheManager;

	beforeEach(() => {
		vi.clearAllMocks();
		opusCacheManager = new OpusCacheManager(MOCK_CACHE_DIRECTORY);
	});

	describe('scan', () => {
		it('should initialize and scan directory for opus files', async () => {
			mockedReaddir.mockResolvedValue([
				'never_gonna_give_you_up_rick_astley_213.opus',
				'bohemian_rhapsody_queen_354.opus',
				'not_an_opus.mp3',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			expect(mockedReaddir).toHaveBeenCalledWith(MOCK_CACHE_DIRECTORY);
			expect(opusCacheManager.entryCount).toBe(2);
		});

		it('should delete leftover `.part` files and not index them', async () => {
			mockedReaddir.mockResolvedValue([
				'bohemian_rhapsody_queen_354.opus',
				'falling_forever_darkwaves_283.opus.part',
			] as unknown as Awaited<ReturnType<typeof readdir>>);
			mockedUnlink.mockResolvedValue(undefined);

			await opusCacheManager.scan();

			expect(mockedUnlink).toHaveBeenCalledWith(
				join(MOCK_CACHE_DIRECTORY, 'falling_forever_darkwaves_283.opus.part'),
			);
			expect(mockedUnlink).toHaveBeenCalledTimes(1);
			expect(opusCacheManager.entryCount).toBe(1);
		});

		it('should keep scanning when deleting a `.part` file fails', async () => {
			mockedReaddir.mockResolvedValue([
				'bohemian_rhapsody_queen_354.opus',
				'falling_forever_darkwaves_283.opus.part',
			] as unknown as Awaited<ReturnType<typeof readdir>>);
			mockedUnlink.mockRejectedValue(new Error('EACCES'));

			await opusCacheManager.scan();

			expect(opusCacheManager.entryCount).toBe(1);
		});
	});

	describe('findMatch', () => {
		it('should find exact match by title and author', async () => {
			mockedReaddir.mockResolvedValue([
				'never_gonna_give_you_up_rick_astley_213.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			const match = opusCacheManager.findMatch(
				'never gonna give you up',
				'rick astley',
				213,
			);

			expect(match).not.toBeNull();
			expect(match?.filename).toBe(
				'never_gonna_give_you_up_rick_astley_213.opus',
			);
		});

		it('should find match with duration tolerance', async () => {
			mockedReaddir.mockResolvedValue([
				'song_title_artist_200.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			const match = opusCacheManager.findMatch('song title artist', '', 203);

			expect(match).not.toBeNull();
			expect(match?.filename).toBe('song_title_artist_200.opus');
		});

		it('should not find match when duration exceeds tolerance', async () => {
			mockedReaddir.mockResolvedValue([
				'song_title_artist_200.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			const match = opusCacheManager.findMatch('song title artist', '', 210);

			expect(match).toBeNull();
		});

		it('should return null when index is empty', async () => {
			mockedReaddir.mockResolvedValue(
				[] as unknown as Awaited<ReturnType<typeof readdir>>,
			);

			await opusCacheManager.scan();

			const match = opusCacheManager.findMatch('any song', 'any artist', 180);

			expect(match).toBeNull();
		});

		it('should handle live streams (null duration) matching zero duration', async () => {
			mockedReaddir.mockResolvedValue([
				'live_stream_streamer.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			const match = opusCacheManager.findMatch('live stream', 'streamer', 0);

			expect(match).not.toBeNull();
			expect(match?.filename).toBe('live_stream_streamer.opus');
		});

		it('should not match live streams with non-zero duration', async () => {
			mockedReaddir.mockResolvedValue([
				'live_stream_streamer.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			const match = opusCacheManager.findMatch('live stream', 'streamer', 180);

			expect(match).toBeNull();
		});

		it('should match remastered variants', async () => {
			mockedReaddir.mockResolvedValue([
				'lovesong_2010_remaster_the_cure_209.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			const match = opusCacheManager.findMatch('Lovesong', 'The Cure', 209);

			expect(match).not.toBeNull();
			expect(match?.filename).toBe('lovesong_2010_remaster_the_cure_209.opus');
		});

		it('should match single version variants', async () => {
			mockedReaddir.mockResolvedValue([
				'personal_jesus_single_version_depeche_mode_226.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			const match = opusCacheManager.findMatch(
				'Personal Jesus',
				'Depeche Mode',
				226,
			);

			expect(match).not.toBeNull();
			expect(match?.filename).toBe(
				'personal_jesus_single_version_depeche_mode_226.opus',
			);
		});

		it('should not match different songs with shared author words', async () => {
			mockedReaddir.mockResolvedValue([
				'zrobmy_to_republika_195.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			const match = opusCacheManager.findMatch('Hibernatus', 'Republika', 253);

			expect(match).toBeNull();
		});

		it('should not match when title matches but author does not', async () => {
			mockedReaddir.mockResolvedValue([
				'awesome_song_artist_one_200.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			const match = opusCacheManager.findMatch(
				'awesome song',
				'different person',
				200,
			);

			expect(match).toBeNull();
		});
	});

	describe('scan with edge-case filenames', () => {
		it('should skip files with no underscore separator (single-part name)', async () => {
			mockedReaddir.mockResolvedValue([
				'singleword.opus',
				'song_artist_180.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			expect(opusCacheManager.entryCount).toBe(1);
		});

		it('should skip files where text before duration is empty', async () => {
			mockedReaddir.mockResolvedValue([
				'_123.opus',
				'song_artist_180.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			expect(opusCacheManager.entryCount).toBe(1);
		});
	});

	describe('addEntry', () => {
		it('should add entry to index', async () => {
			mockedReaddir.mockResolvedValue(
				[] as unknown as Awaited<ReturnType<typeof readdir>>,
			);

			await opusCacheManager.scan();

			opusCacheManager.addEntry({
				filename: 'new_song_artist_180.opus',
				title: 'new song artist',
				author: '',
				durationSeconds: 180,
			});

			expect(opusCacheManager.entryCount).toBe(1);

			const match = opusCacheManager.findMatch('new song', 'artist', 180);
			expect(match?.filename).toBe('new_song_artist_180.opus');
		});

		it('should update existing entry when adding duplicate filename', async () => {
			mockedReaddir.mockResolvedValue(
				[] as unknown as Awaited<ReturnType<typeof readdir>>,
			);

			await opusCacheManager.scan();

			opusCacheManager.addEntry({
				filename: 'song_artist_180.opus',
				title: 'song artist',
				author: '',
				durationSeconds: 180,
			});

			opusCacheManager.addEntry({
				filename: 'song_artist_180.opus',
				title: 'updated song artist',
				author: '',
				durationSeconds: 180,
			});

			expect(opusCacheManager.entryCount).toBe(1);
		});

		it('should add entry without prior scan (no fuse index)', () => {
			opusCacheManager.addEntry({
				filename: 'song_artist_200.opus',
				title: 'song artist',
				author: '',
				durationSeconds: 200,
			});

			expect(opusCacheManager.entryCount).toBe(1);
		});

		it('should update existing entry without prior scan (no fuse index)', () => {
			opusCacheManager.addEntry({
				filename: 'song_artist_200.opus',
				title: 'song artist',
				author: '',
				durationSeconds: 200,
			});

			opusCacheManager.addEntry({
				filename: 'song_artist_200.opus',
				title: 'updated song',
				author: '',
				durationSeconds: 200,
			});

			expect(opusCacheManager.entryCount).toBe(1);
		});
	});

	describe('removeEntry', () => {
		it('should remove entry from index', async () => {
			mockedReaddir.mockResolvedValue([
				'song_artist_180.opus',
			] as unknown as Awaited<ReturnType<typeof readdir>>);

			await opusCacheManager.scan();

			expect(opusCacheManager.entryCount).toBe(1);

			opusCacheManager.removeEntry('song_artist_180.opus');

			expect(opusCacheManager.entryCount).toBe(0);
		});

		it('should remove entry without prior scan (no fuse index)', () => {
			opusCacheManager.addEntry({
				filename: 'song_artist_200.opus',
				title: 'song artist',
				author: '',
				durationSeconds: 200,
			});

			expect(opusCacheManager.entryCount).toBe(1);

			opusCacheManager.removeEntry('song_artist_200.opus');

			expect(opusCacheManager.entryCount).toBe(0);
		});

		it('should do nothing when removing non-existent entry without fuse', () => {
			opusCacheManager.removeEntry('nonexistent.opus');

			expect(opusCacheManager.entryCount).toBe(0);
		});
	});

	describe('getFilePath', () => {
		it('should get correct file path', async () => {
			mockedReaddir.mockResolvedValue(
				[] as unknown as Awaited<ReturnType<typeof readdir>>,
			);

			await opusCacheManager.scan();

			const filePath = opusCacheManager.getFilePath('song_artist_180.opus');

			expect(filePath).toBe(`${MOCK_CACHE_DIRECTORY}/song_artist_180.opus`);
		});
	});

	describe('directory getter', () => {
		it('should return the cache directory', () => {
			expect(opusCacheManager.directory).toBe(MOCK_CACHE_DIRECTORY);
		});
	});

	describe('audio duration', () => {
		const filename = 'never_gonna_give_you_up_rick_astley_213.opus';

		it('should return the stored audio duration', async () => {
			mockedRedis.hget.mockResolvedValue('205000');

			await expect(opusCacheManager.getAudioDurationMS(filename)).resolves.toBe(
				205_000,
			);
			expect(mockedRedis.hget).toHaveBeenCalledWith(
				'discord-bot:opus-cache:audio-duration-ms',
				filename,
			);
		});

		it('should return `null` when no audio duration is stored', async () => {
			mockedRedis.hget.mockResolvedValue(null);

			await expect(
				opusCacheManager.getAudioDurationMS(filename),
			).resolves.toBeNull();
		});

		it('should return `null` for an invalid stored value', async () => {
			mockedRedis.hget.mockResolvedValue('not-a-number');

			await expect(
				opusCacheManager.getAudioDurationMS(filename),
			).resolves.toBeNull();
		});

		it('should return `null` and report when Redis fails', async () => {
			const redisError = new Error('Connection lost');
			mockedRedis.hget.mockRejectedValue(redisError);

			await expect(
				opusCacheManager.getAudioDurationMS(filename),
			).resolves.toBeNull();
			expect(mockedCaptureException).toHaveBeenCalledWith(redisError);
		});

		it('should store the audio duration', async () => {
			mockedRedis.hset.mockResolvedValue(1);

			await opusCacheManager.setAudioDurationMS(filename, 205_000);

			expect(mockedRedis.hset).toHaveBeenCalledWith(
				'discord-bot:opus-cache:audio-duration-ms',
				filename,
				205_000,
			);
		});

		it('should not store a zero audio duration', async () => {
			await opusCacheManager.setAudioDurationMS(filename, 0);

			expect(mockedRedis.hset).not.toHaveBeenCalled();
		});

		it('should report when storing the audio duration fails', async () => {
			const redisError = new Error('Connection lost');
			mockedRedis.hset.mockRejectedValue(redisError);

			await opusCacheManager.setAudioDurationMS(filename, 205_000);

			expect(mockedCaptureException).toHaveBeenCalledWith(redisError);
		});
	});

	describe('deleteEntry', () => {
		it('should return early when filename is undefined', async () => {
			await opusCacheManager.deleteEntry(undefined);

			expect(mockedUnlink).not.toHaveBeenCalled();
			expect(mockedLogger.warn).not.toHaveBeenCalled();
			expect(mockedLogger.error).not.toHaveBeenCalled();
			expect(mockedCaptureException).not.toHaveBeenCalled();
		});

		it('should return early when filename is empty string', async () => {
			await opusCacheManager.deleteEntry('');

			expect(mockedUnlink).not.toHaveBeenCalled();
			expect(mockedLogger.warn).not.toHaveBeenCalled();
			expect(mockedLogger.error).not.toHaveBeenCalled();
			expect(mockedCaptureException).not.toHaveBeenCalled();
		});

		it('should successfully delete file', async () => {
			const filename = 'never_gonna_give_you_up_rick_astley_213.opus';
			mockedUnlink.mockResolvedValue(undefined);

			await opusCacheManager.deleteEntry(filename);

			expect(mockedUnlink).toHaveBeenCalledWith(
				`${MOCK_CACHE_DIRECTORY}/${filename}`,
			);
			expect(mockedRedis.hdel).toHaveBeenCalledWith(
				'discord-bot:opus-cache:audio-duration-ms',
				filename,
			);
			expect(mockedLogger.warn).not.toHaveBeenCalled();
			expect(mockedLogger.error).not.toHaveBeenCalled();
			expect(mockedCaptureException).not.toHaveBeenCalled();
		});

		it('should silently return when file does not exist (ENOENT)', async () => {
			const filename = 'never_gonna_give_you_up_rick_astley_213.opus';
			const enoentError = new Error('ENOENT: no such file or directory');
			mockedUnlink.mockRejectedValue(enoentError);

			await opusCacheManager.deleteEntry(filename);

			expect(mockedUnlink).toHaveBeenCalledWith(
				`${MOCK_CACHE_DIRECTORY}/${filename}`,
			);
			expect(mockedLogger.warn).not.toHaveBeenCalled();
			expect(mockedLogger.error).not.toHaveBeenCalled();
			expect(mockedCaptureException).not.toHaveBeenCalled();
		});

		it('should log error and capture exception for other filesystem errors', async () => {
			const filename = 'never_gonna_give_you_up_rick_astley_213.opus';
			const permissionError = new Error('EACCES: permission denied');
			mockedUnlink.mockRejectedValue(permissionError);

			await opusCacheManager.deleteEntry(filename);

			expect(mockedUnlink).toHaveBeenCalledWith(
				`${MOCK_CACHE_DIRECTORY}/${filename}`,
			);
			expect(mockedLogger.warn).not.toHaveBeenCalled();
			expect(mockedLogger.error).toHaveBeenCalledWith(
				permissionError,
				'Failed to delete Opus cache entry',
			);
			expect(mockedCaptureException).toHaveBeenCalledWith(permissionError);
		});

		it('should handle non-Error exceptions', async () => {
			const filename = 'never_gonna_give_you_up_rick_astley_213.opus';
			const stringError = 'Something went wrong';
			mockedUnlink.mockRejectedValue(stringError);

			await opusCacheManager.deleteEntry(filename);

			expect(mockedUnlink).toHaveBeenCalledWith(
				`${MOCK_CACHE_DIRECTORY}/${filename}`,
			);
			expect(mockedLogger.warn).not.toHaveBeenCalled();
			expect(mockedLogger.error).toHaveBeenCalledWith(
				stringError,
				'Failed to delete Opus cache entry',
			);
			expect(mockedCaptureException).toHaveBeenCalledWith(stringError);
		});
	});

	describe('generateFilename', () => {
		it('should generate filename with title, author, and duration', () => {
			const result = opusCacheManager.generateFilename({
				title: 'Never Gonna Give You Up',
				author: 'Rick Astley',
				durationMS: 213000,
			});

			expect(result).toBe('never_gonna_give_you_up_rick_astley_213.opus');
		});

		it('should omit duration for live streams (zero duration)', () => {
			const result = opusCacheManager.generateFilename({
				title: 'Live Stream',
				author: 'Streamer',
				durationMS: 0,
			});

			expect(result).toBe('live_stream_streamer.opus');
		});

		it('should use "unknown_title" for empty title', () => {
			const result = opusCacheManager.generateFilename({
				title: '',
				author: 'Artist',
				durationMS: 180000,
			});

			expect(result).toBe('unknown_title_artist_180.opus');
		});

		it('should use "unknown_artist" for empty author', () => {
			const result = opusCacheManager.generateFilename({
				title: 'Song',
				author: '',
				durationMS: 180000,
			});

			expect(result).toBe('song_unknown_artist_180.opus');
		});

		it('should truncate long titles', () => {
			const longTitle = 'a'.repeat(150);
			const result = opusCacheManager.generateFilename({
				title: longTitle,
				author: 'Artist',
				durationMS: 180000,
			});

			expect(result.length).toBeLessThanOrEqual(100 + 50 + 10 + 6);
			expect(result).toMatch(/^a{100}_artist_180\.opus$/);
		});

		it('should truncate long author names', () => {
			const longAuthor = 'b'.repeat(100);
			const result = opusCacheManager.generateFilename({
				title: 'Song',
				author: longAuthor,
				durationMS: 180000,
			});

			expect(result).toMatch(/^song_b{50}_180\.opus$/);
		});

		it('should round duration to nearest second', () => {
			const result = opusCacheManager.generateFilename({
				title: 'Song',
				author: 'Artist',
				durationMS: 180500,
			});

			expect(result).toBe('song_artist_181.opus');
		});

		it('should handle special characters in title and author', () => {
			const result = opusCacheManager.generateFilename({
				title: 'Song: Part 1 (feat. Guest)',
				author: 'Artist & Band',
				durationMS: 200000,
			});

			expect(result).toBe('song_part_1_(feat._guest)_artist_&_band_200.opus');
		});
	});

	describe('static getDirectoryPath', () => {
		beforeEach(() => {
			vi.resetModules();
			mockedGetEnvironmentVariable.mockReturnValue('development');
		});

		it('returns /opus-cache in production environment', () => {
			mockedGetEnvironmentVariable.mockReturnValue('production');

			const result = OpusCacheManager.getDirectoryPath();

			expect(result).toBe('/opus-cache');
			expect(mockedExistsSync).not.toHaveBeenCalled();
			expect(mockedMkdirSync).not.toHaveBeenCalled();
		});
	});
});
