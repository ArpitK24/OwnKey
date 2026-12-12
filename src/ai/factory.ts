import { AIProvider } from './provider.js';
import { DEFAULT_MODELS } from '../config/models.js';
import { GeminiProvider } from './gemini.js';
import { OpenAIProvider } from './openai.js';
import { AnthropicProvider } from './anthropic.js';
import { OllamaProvider } from './ollama.js';
import { ConfigError } from '../types/index.js';
import { configManager } from '../config/manager.js';
import { logger } from '../utils/logger.js';

/**
 * Factory for creating AI provider instances
 */
export class AIProviderFactory {
    /**
     * Create an AI provider instance based on configuration
     */
    static async createProvider(overrides: { model?: string } = {}): Promise<AIProvider> {
        const config = await configManager.load();

        if (!config.activeProvider) {
            throw new ConfigError('No active AI provider configured. Run: ownkey config');
        }

        const provider = config.activeProvider;
        const apiKey = provider === 'ollama' ? null : await configManager.getApiKey(provider, { config });

        logger.verbose(`Creating ${provider} provider...`);

        switch (provider) {
            case 'gemini':
                if (!apiKey) {
                    throw new ConfigError('Gemini API key not found. Run: ownkey config');
                }
                const geminiModel = overrides.model || config.providers.gemini?.model || GeminiProvider.getRecommendedModel();
                return new GeminiProvider(apiKey, geminiModel);

            case 'openai':
                if (!apiKey) {
                    throw new ConfigError('OpenAI API key not found. Run: ownkey config');
                }
                const openaiModel = overrides.model || config.providers.openai?.model || DEFAULT_MODELS.openai;
                return new OpenAIProvider(apiKey, openaiModel, config.providers.openai?.endpoint);

            case 'anthropic':
                if (!apiKey) {
                    throw new ConfigError('Anthropic API key not found. Run: ownkey config');
                }
                const anthropicModel = overrides.model || config.providers.anthropic?.model || DEFAULT_MODELS.anthropic;
                return new AnthropicProvider(apiKey, anthropicModel);

            case 'ollama':
                // Ollama doesn't require API key - runs locally
                const ollamaModel = overrides.model || config.providers.ollama?.model || DEFAULT_MODELS.ollama;
                const ollamaBaseUrl = config.providers.ollama?.endpoint || 'http://localhost:11434';
                return new OllamaProvider(undefined, ollamaModel, ollamaBaseUrl);

            default:
                throw new ConfigError(`Unknown provider: ${provider}`);
        }
    }

    /**
     * Test provider connection
     */
    static async testProvider(provider: AIProvider): Promise<boolean> {
        try {
            logger.verbose('Testing provider connection...');
            const result = await provider.testConnection();
            if (result) {
                logger.success('Provider connection successful');
            } else {
                logger.error('Provider connection failed');
            }
            return result;
        } catch (error) {
            logger.error('Provider test error', error as Error);
            return false;
        }
    }

    /**
     * Get recommended model for a provider
     */
    static getRecommendedModel(provider: string): string {
        switch (provider) {
            case 'gemini':
                return GeminiProvider.getRecommendedModel();
            case 'openai':
                return DEFAULT_MODELS.openai;
            case 'anthropic':
                return DEFAULT_MODELS.anthropic;
            case 'ollama':
                return DEFAULT_MODELS.ollama;
            default:
                return '';
        }
    }

    /**
     * Get available models for a provider
     */
    static async getAvailableModels(provider: string, apiKey: string): Promise<string[]> {
        try {
            switch (provider) {
                case 'gemini':
                    return await GeminiProvider.getAvailableModels(apiKey);
                case 'openai':
                    return await OpenAIProvider.getAvailableModels(apiKey);
                case 'anthropic':
                    return await AnthropicProvider.getAvailableModels(apiKey);
                case 'ollama':
                    return await OllamaProvider.getAvailableModels(apiKey || undefined);
                default:
                    return [];
            }
        } catch (error) {
            logger.error(`Failed to fetch models for ${provider}:`, error as Error);
            return [AIProviderFactory.getRecommendedModel(provider)];
        }
    }
}
