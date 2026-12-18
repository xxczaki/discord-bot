import { readFile } from 'node:fs/promises';
import {
	createMistral,
	type MistralLanguageModelOptions,
	mistral,
} from '@ai-sdk/mistral';
import { isStepCount, streamText } from 'ai';
import type { ChatInputCommandInteraction } from 'discord.js';
import { EmbedBuilder, type GuildMember } from 'discord.js';
import { useQueue } from 'discord-player';
import logger from '../utils/logger.ts';
import {
	formatToolArgs,
	generateSuccessMessage,
	generateSystemPrompt,
	getAvailableTools,
	isReadOnlyTool,
	MISTRAL_PROVIDER_OPTIONS,
	PROMPT_MODEL_ID,
	type ToolContext,
	type ToolResult,
} from '../utils/promptTools.ts';
import { RateLimiter } from '../utils/RateLimiter.ts';

const rateLimiter = RateLimiter.getInstance('prompt-command', 100, 24);

const MAX_TEXT_REPLY_OUTPUT_TOKENS = 200;
const MAX_TEXT_REPLY_CHARS = 400;

export default async function promptCommandHandler(
	interaction: ChatInputCommandInteraction,
) {
	const { MISTRAL_API_KEY: apiKey, MISTRAL_SA_TOKEN_PATH: tokenPath } =
		process.env;

	if (!apiKey && !tokenPath) {
		return interaction.editReply('The `/prompt` command is not available.');
	}

	const voiceChannel = (interaction.member as GuildMember).voice.channel;

	if (!voiceChannel) {
		return interaction.editReply('You are not connected to a voice channel!');
	}

	if (!rateLimiter.canMakeCall()) {
		return interaction.editReply(
			'Daily rate limit reached (100 calls per day). Try again tomorrow.',
		);
	}

	const prompt = interaction.options.getString('prompt', true);

	const embed = new EmbedBuilder()
		.setTitle('Prompt')
		.setColor('Blue')
		.setDescription('Processing…');
	await interaction.editReply({ embeds: [embed] });

	try {
		const queue = useQueue();
		const currentTrack = queue?.currentTrack ?? null;

		const toolContext: ToolContext = {
			queue,
			currentTrackTitle: currentTrack?.title ?? 'None',
			currentTrackAuthor: currentTrack?.author ?? 'N/A',
			trackCount: queue?.tracks.size ?? 0,
			interaction,
			voiceChannel,
		};

		// Resolve on each request so kubelet can rotate the token between tool calls.
		const provider =
			!apiKey && tokenPath
				? createMistral({
						apiKey: async () => {
							const token = (await readFile(tokenPath, 'utf8')).trim();
							if (!token)
								throw new Error('Empty Mistral service account token');
							return token;
						},
					})
				: mistral;

		const result = streamText({
			model: provider(PROMPT_MODEL_ID),
			instructions: generateSystemPrompt(toolContext),
			prompt: `User request: "${prompt}"`,
			tools: getAvailableTools(toolContext),
			stopWhen: isStepCount(5),
			maxRetries: 2,
			temperature: 0.1,
			maxOutputTokens: MAX_TEXT_REPLY_OUTPUT_TOKENS,
			providerOptions: {
				mistral: MISTRAL_PROVIDER_OPTIONS satisfies MistralLanguageModelOptions,
			},
		});

		rateLimiter.incrementCall();

		const completedActions: string[] = [];
		let textReply = '';

		const pendingTools = new Map<string, string>();

		for await (const part of result.stream) {
			if (part.type === 'tool-call') {
				pendingTools.set(part.toolCallId, part.toolName);
			} else if (part.type === 'tool-result') {
				const toolName = pendingTools.get(part.toolCallId);
				if (!toolName) continue;
				pendingTools.delete(part.toolCallId);

				if (isReadOnlyTool(toolName)) continue;

				const output = 'output' in part ? part.output : undefined;
				const toolResult = output as ToolResult | undefined;
				const input = ('input' in part ? part.input : undefined) as
					| Record<string, unknown>
					| undefined;

				const successMsg = generateSuccessMessage(toolName, toolResult ?? {});
				const formattedArgs = input ? formatToolArgs(input) : undefined;
				const line = formattedArgs
					? `✅ ${successMsg} (${formattedArgs})`
					: `✅ ${successMsg}`;
				completedActions.push(line);

				embed.setDescription(completedActions.join('\n'));
				await interaction.editReply({ embeds: [embed] });
			} else if (part.type === 'text-delta') {
				if (textReply.length < MAX_TEXT_REPLY_CHARS) {
					textReply += part.text;
				}
			} else if (part.type === 'error') {
				/* v8 ignore start */
				const streamError = 'error' in part ? part.error : 'Unknown error';
				/* v8 ignore stop */
				logger.error({ error: streamError }, '[Prompt] Stream error');
			}
		}

		const { inputTokens, outputTokens } = await result.usage;
		const totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
		const footer = `${PROMPT_MODEL_ID} · ${totalTokens.toLocaleString()} tokens`;
		const trimmedReply = textReply.trim().slice(0, MAX_TEXT_REPLY_CHARS);

		if (completedActions.length > 0) {
			embed.setTitle('✅ Prompt').setColor('Green').setFooter({ text: footer });
		} else if (trimmedReply.length > 0) {
			embed
				.setTitle('Prompt')
				.setColor('Blue')
				.setDescription(trimmedReply)
				.setFooter({ text: footer });
		} else {
			embed
				.setTitle('❌ Prompt')
				.setColor('Red')
				.setDescription(
					'No actions were performed. The request might not match any tracks in the queue.',
				)
				.setFooter({ text: footer });
		}

		await interaction.editReply({ embeds: [embed] });
	} catch (error) {
		logger.error({ error }, '[Prompt] Command failed');
		embed
			.setTitle('Prompt')
			.setColor('Red')
			.setDescription(
				'Something went wrong while processing your request. Please try again.',
			);
		await interaction.editReply({ embeds: [embed] });
	}
}
