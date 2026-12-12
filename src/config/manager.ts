import { createHash } from 'crypto';
import { replaceFile } from '../utils/replace-file.js';
import { Config, ConfigError, AIProvider } from '../types/index.js';
import { readFile, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { logger } from '../utils/logger.js';
import { keychainManager } from './keychain.js';
import { DEFAULT_CONFIG, CONFIG_DIR, CONFIG_FILE } from './defaults.js';

function openAIEndpoint(endpoint?: string): string {
    return (endpoint || 'https://api.openai.com/v1').replace(/\/+$/, '');
}

function openAIKeySlot(endpoint?: string): `openai:${string}` {
    return `openai:${createHash('sha256').update(openAIEndpoint(endpoint)).digest('hex')}`;
}

export class ConfigManager {
    private configPath: string;
    private config: Config | null = null;

    constructor() {
        this.configPath = join(homedir(), CONFIG_DIR, CONFIG_FILE);
    }

    async ensureConfigDir(): Promise<void> {
        const dir = join(homedir(), CONFIG_DIR);
        if (!existsSync(dir)) {
            await mkdir(dir, { recursive: true });
            logger.verbose(`Created config directory: ${dir}`);
        }
    }

    async exists(): Promise<boolean> {
        return existsSync(this.configPath);
    }

    async load(): Promise<Config> {
        if (this.config) {
            return this.config;
        }

        if (!existsSync(this.configPath)) {
            logger.verbose('No config file found, using defaults');
            this.config = { ...DEFAULT_CONFIG };
            return this.config;
        }

        try {
            const content = await readFile(this.configPath, 'utf-8');
            const loaded = JSON.parse(content);

            // Merge with defaults to ensure all fields exist
            this.config = {
                ...DEFAULT_CONFIG,
                ...loaded,
                providers: {
                    ...DEFAULT_CONFIG.providers,
                    ...loaded.providers,
                },
                defaults: {
                    ...DEFAULT_CONFIG.defaults,
                    ...loaded.defaults,
                },
            };

            logger.verbose('Loaded configuration from file');
            return this.config!;
        } catch (error) {
            throw new ConfigError('Failed to load configuration file', error);
        }
    }

    async save(config: Config): Promise<void> {
        await this.ensureConfigDir();

        try {
            const content = JSON.stringify(config, null, 2);
            await replaceFile(this.configPath, content);
            this.config = config;
            logger.verbose('Saved configuration to file');
        } catch (error) {
            throw new ConfigError('Failed to save configuration file', error);
        }
    }

    async update(updates: Partial<Config>): Promise<void> {
        const current = await this.load();
        const updated = {
            ...current,
            ...updates,
            providers: {
                ...current.providers,
                ...updates.providers,
            },
            defaults: {
                ...current.defaults,
                ...updates.defaults,
            },
        };
        await this.save(updated);
    }

    /**
     * Save the optional Postgres connection string (Supabase or any Postgres).
     */
    async setDatabaseUrl(url: string): Promise<void> {
        const config = await this.load();
        config.databaseUrl = url;
        // Clear legacy fields so there is a single source of truth
        delete config.supabaseUrl;
        delete config.supabaseServiceRoleKey;
        await this.save(config);
    }

    async clearDatabase(): Promise<void> {
        const config = await this.load();
        delete config.databaseUrl;
        delete config.supabaseUrl;
        delete config.supabaseServiceRoleKey;
        await this.save(config);
    }

    /**
     * Resolve the Postgres connection string, honouring the legacy supabaseUrl field
     * when it already holds a postgres:// URL.
     */
    getDatabaseUrl(config: Config): string | undefined {
        if (config.databaseUrl) return config.databaseUrl;
        if (config.supabaseUrl && /^postgres(ql)?:\/\//i.test(config.supabaseUrl)) {
            return config.supabaseUrl;
        }
        return undefined;
    }

    /**
     * Set the active provider. apiKey is optional when one is already stored
     * (or for Ollama, which needs none).
     */
    async setProvider(
        provider: AIProvider,
        apiKey?: string,
        model?: string,
        endpoint?: string
    ): Promise<void> {
        const current = await this.load();
        const existing = current.providers[provider];
        const existingEndpoint = provider === 'openai' ? current.providers.openai?.endpoint : undefined;
        if (provider === 'openai' && endpoint !== undefined &&
            openAIEndpoint(endpoint) !== openAIEndpoint(existingEndpoint) && !apiKey) {
            throw new ConfigError('Provide --api-key when changing the OpenAI-compatible endpoint.');
        }

        const config: Config = { ...current, activeProvider: provider, providers: { ...current.providers } };
        config.providers[provider] = {
            ...existing,
            ...(model ? { model } : {}),
            ...(endpoint !== undefined ? { endpoint } : {}),
        };

        // Stage OpenAI credentials in a separate slot so either config version reads the right key.
        if (provider === 'openai' && apiKey) {
            const settings = config.providers.openai!;
            await keychainManager.setApiKey(openAIKeySlot(settings.endpoint), apiKey);
            settings.endpointScopedKey = true;
        } else if (apiKey) {
            await keychainManager.setApiKey(provider, apiKey);
        }
        await this.save(config);
    }

    async getApiKey(provider?: AIProvider, options: { readOnly?: boolean; config?: Config } = {}): Promise<string | null> {
        // A request must look up credentials using the same config snapshot as its URL.
        const config = options.config ?? await this.load();
        const targetProvider = provider || config.activeProvider;

        if (!targetProvider) {
            return null;
        }

        const openai = config.providers.openai;
        const slot = targetProvider === 'openai' && openai?.endpointScopedKey ? openAIKeySlot(openai.endpoint) : targetProvider;
        return await keychainManager.getApiKey(slot, { readOnly: options.readOnly });
    }

    async validate(): Promise<{ valid: boolean; errors: string[] }> {
        const errors: string[] = [];

        try {
            const config = await this.load();

            // Check if at least one provider is configured
            if (!config.activeProvider) {
                errors.push('No active AI provider configured. Run: ownkey config');
            }

            // Check if API key exists for active provider
            if (config.activeProvider && config.activeProvider !== 'ollama') {
                const apiKey = await this.getApiKey(config.activeProvider);
                if (!apiKey) {
                    errors.push(`No API key found for ${config.activeProvider}`);
                }
            }

            return { valid: errors.length === 0, errors };
        } catch (error) {
            errors.push('Failed to load configuration');
            return { valid: false, errors };
        }
    }

    async reset(): Promise<void> {
        await keychainManager.clearApiKeys();
        await this.save(DEFAULT_CONFIG);
    }
}

export const configManager = new ConfigManager();
