# xxczaki/discord-bot

[![CI](https://github.com/xxczaki/discord-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/xxczaki/discord-bot/actions/workflows/ci.yml) [![Coverage Status](https://coveralls.io/repos/github/xxczaki/discord-bot/badge.svg?branch=main)](https://coveralls.io/github/xxczaki/discord-bot?branch=main) [![Artifact Hub](https://img.shields.io/endpoint?url=https://artifacthub.io/badge/repository/xxczaki)](https://artifacthub.io/packages/helm/xxczaki/discord-bot)

> 🎵 Feature-rich Discord music bot with caching, AI-powered queue control, and more

![Preview of the `/play` command](https://github.com/user-attachments/assets/2279d0ff-a248-489c-b880-1d6bcf0c2f7f)

## Features

- Music playback from SoundCloud, with Spotify search and metadata bridging (YouTube opt-in via `ENABLE_YOUTUBE`)
	- On-disk Opus file cache with fuzzy matching for instant replays
	- Redis-backed query cache for fast repeated searches
- Audio filters (bassboost, nightcore, 8D, and more) and adjustable tempo
- Spotify-like volume normalization
- AI-powered natural language queue control (`/prompt`)
- Slash commands with autocomplete and interactive buttons throughout
- Playlist management via a dedicated Discord channel
	- Queue up to 5 playlists at once, with head/tail slicing
- Queue tools: deduplicate, sort, shuffle, move, and more
- Queue recovery across graceful restarts and stream errors
- Redis-backed playback statistics (top tracks, requesters, playlists)
- Lockdown mode for restricting command access temporarily
- Maintenance mode via Kubernetes API
- Tic-tac-toe
- Integration with Sentry for error tracking
- Structured logging with Pino
- Easy deployment with a [Helm chart](./deploy/chart), published at https://xxczaki.github.io/charts

## Development

First, install the Node.js version defined in the `.nvmrc` file and pnpm (ideally through Corepack).

```sh
# Install dependencies
$ pnpm install

# Start the bot in development mode
$ pnpm start

# Build the bot for production
$ pnpm build

# Lint, type check, and test
$ pnpm lint && pnpm tsc && pnpm test

# Test with coverage report
$ pnpm test:coverage
```

If you are using VS Code or a compatible editor, you can start the bot with a debugger attached using the `debug` task.

### Local secrets

Copy `.env.example` to `.env`. Use a separate Discord application for development, so a local run never signs in as the production bot. `TOKEN` and `CLIENT_ID` must come from the same application.

`SENTRY_DSN` and the Spotify credentials can stay empty. Local errors are then not reported, and Spotify search uses anonymous access.

Secrets can be [1Password references](https://developer.1password.com/docs/cli/secret-references) instead of plain values, e.g., `TOKEN="op://Private/discord-bot-dev/token"`. Node.js doesn't resolve them, so start the bot through the 1Password CLI:

```sh
$ op run --env-file=.env -- pnpm start
```

The `debug` task doesn't resolve them either. To debug, run the command above in a JavaScript Debug Terminal.

## Prompt Benchmark

The `/prompt` command is powered by LLM tool calling. To find the best model for this use case, we run a benchmark suite of 19 real-world prompts against multiple models, measuring accuracy (correct tool calls) and latency (TTFT + total time).

```sh
# Requires OPENAI_API_KEY and MISTRAL_API_KEY in .env
$ pnpm prompt-benchmark

# With 1Password references in .env
$ op run --env-file=.env -- pnpm prompt-benchmark
```

<details>
<summary>Disqualified models</summary>

| Model | Provider | Reason |
|---|---|---|
| gpt-5-mini (medium) | OpenAI | Slower and less accurate than gpt-5-mini (low) – more reasoning effort hurts on tool-calling tasks |
| gpt-5-nano (medium) | OpenAI | 2x slower than gpt-5-nano (low) with no accuracy benefit |
| gpt-4.1-nano | OpenAI | Consistently worst accuracy (66-71%) across all runs |
| ministral-14b | Mistral | No clear niche – slower than ministral-8b, less accurate than mistral-small-4, inconsistent latency |

</details>

## Limitations

The bot is designed to run as a single instance serving one Discord server at a time, typically on one voice channel at once. It does not scale horizontally – for multi-tenant hosting, run a separate instance per server.

## Versioning policy

- the Docker images are tagged with commit SHAs
- the Helm chart uses a `MAJOR.MINOR.PATCH` format where:
	- the `PATCH` increases with each Docker image update
	- the `MINOR` increases when other changes are made to the chart itself, e.g., when a Redis version is updated (set `version` in `deploy/chart/Chart.yaml` to the new `MAJOR.MINOR.0`; CI otherwise publishes the next patch)

## Stability

The project should be consider to be in a **pre-alpha** stage:
- frequent nightly builds are released
- breaking changes occur often
- existing features may evolve or be removed without notice

No timeline for an alpha/beta release is planned.

## Legal

Please read the [Legal Disclaimer](./legal.md) before using this software.

## AI disclosure

This project contains code generated by Large Language Models (LLMs), under human supervision and proofreading.

### License

[FSL-1.1-MIT](./LICENSE)
