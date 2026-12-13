import { createHash, randomUUID } from 'crypto';
import { replaceFile } from '../utils/replace-file.js';
import { Config, ConfigError, AIProvider, AI_PROVIDERS } from '../types/index.js';
import { readFile, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { logger } from '../utils/logger.js';
import { keychainManager, validCredentialSlots, type CredentialSlot } from './keychain.js';
import { DEFAULT_CONFIG, CONFIG_FILE } from './defaults.js';

function openAIEndpoint(endpoint?: string): string {
    return (endpoint || 'https://api.openai.com/v1').replace(/\/+$/, '');
}

function openAIKeySlot(endpoint?: string): `openai:${string}` {
    return `openai:${createHash('sha256').update(openAIEndpoint(endpoint)).digest('hex')}`;
}

function credentialSlot(config: Config, provider: AIProvider): CredentialSlot {
    const version = config.keyVersions?.[provider];
    const settings = config.providers.openai;
    if (version) {
        const hash = createHash('sha256').update(version);
        if (provider === 'openai') hash.update(openAIEndpoint(settings?.endpoint));
        return `${provider}:${hash.digest('hex')}`;
    }
    if (provider === 'openai' && settings?.endpointScopedKey) return openAIKeySlot(settings.endpoint);
    return provider;
}

// Older releases read only endpoint and use a provider-wide key. Give them a
// non-network URL so they cannot send that key to the newly selected service.
const SCOPED_ENDPOINT = 'ownkey:requires-scoped-credentials';

function serialize(config: Config): string {
    const openai = config.providers.openai;
    const stored = { ...config, providers: { ...config.providers } } as Config & {
        versionedProvider?: AIProvider;
    };
    // Old clients require activeProvider. Omit it for any versioned cloud key
    // so they stop before selecting a stale provider-wide credential.
    const provider = config.activeProvider;
    if (provider && provider !== 'ollama' && config.keyVersions?.[provider]) {
        stored.versionedProvider = provider;
        delete stored.activeProvider;
    }
    if (config.keyVersions?.openai || openai?.endpointScopedKey) {
        const scoped = { ...openai, scopedEndpoint: openAIEndpoint(openai?.endpoint), endpoint: SCOPED_ENDPOINT };
        stored.providers.openai = scoped;
    }
    // Legacy readers treat any truthy pendingReset as permission to delete.
    // Keep the scope and slots together under a name those readers ignore.
    const { pendingReset: slots, pendingResetScope: scope, ...settings } = stored;
    if (!slots) return JSON.stringify(settings, null, 2);
    if (!scope || !/^[a-f0-9]{64}$/.test(scope) || !validCredentialSlots(slots)) {
        throw new ConfigError('Cannot persist an unscoped or invalid reset.');
    }
    return JSON.stringify({ ...settings, scopedReset: { version: 2, scope, slots } }, null, 2);
}

export class ConfigManager {
    private configPath: string;
    private config: Config | null = null;

    constructor(private readonly keys = keychainManager) {
        this.configPath = join(keys.settingsDirectory, CONFIG_FILE);
    }

    async ensureConfigDir(): Promise<void> {
        const dir = this.keys.settingsDirectory;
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
            if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded) ||
                (loaded.pendingReset !== undefined && !validCredentialSlots(loaded.pendingReset)) ||
                (loaded.keyVersions && Object.values(loaded.keyVersions).some(v => typeof v !== 'string')) ||
                (loaded.providers?.openai?.endpoint != null && typeof loaded.providers.openai.endpoint !== 'string')) {
                throw new SyntaxError('Invalid credential settings');
            }

            // Normalize the wire format once. Never combine two reset authorizations.
            if (loaded.scopedReset !== undefined) {
                const record = loaded.scopedReset;
                if (loaded.pendingReset !== undefined || loaded.pendingResetScope !== undefined ||
                    record?.version !== 2 || typeof record.scope !== 'string' ||
                    !/^[a-f0-9]{64}$/.test(record.scope) || !validCredentialSlots(record.slots)) {
                    throw new SyntaxError('Invalid scoped reset record');
                }
                loaded.pendingReset = record.slots;
                loaded.pendingResetScope = record.scope;
                delete loaded.scopedReset;
            }

            if (loaded.versionedProvider) {
                if (!AI_PROVIDERS.includes(loaded.versionedProvider) || !loaded.keyVersions?.[loaded.versionedProvider]) {
                    throw new SyntaxError('Incomplete versioned provider configuration');
                }
                loaded.activeProvider ??= loaded.versionedProvider;
                delete loaded.versionedProvider;
            }
            const openai = loaded.providers?.openai;
            if (openai?.endpoint === SCOPED_ENDPOINT) {
                if (typeof openai.scopedEndpoint !== 'string' || !openai.scopedEndpoint || !(loaded.keyVersions?.openai || openai.endpointScopedKey)) {
                    throw new SyntaxError('Incomplete OpenAI endpoint configuration');
                }
                openai.endpoint = openai.scopedEndpoint;
                delete openai.scopedEndpoint;
            }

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
            const content = serialize(config);
            await replaceFile(this.configPath, content);
            this.config = config;
            logger.verbose('Saved configuration to file');
        } catch (error) {
            throw new ConfigError('Failed to save configuration file', error);
        }
    }

    // A database update also replaces config.json. Reload inside the same lock
    // so it cannot restore a stale provider selection after setup or reset.
    private async changeSettings(change: (config: Config) => void): Promise<void> {
        await this.keys.withStoreLock(async store => {
            this.config = null;
            const config = structuredClone(await this.load());
            await store.remember(config.pendingReset ?? []);
            change(config);
            delete config.pendingReset;
            delete config.pendingResetScope;
            await this.save(config);
        });
    }

    async update(updates: Partial<Config>): Promise<void> {
        await this.changeSettings(config => {
            const providers = { ...config.providers, ...updates.providers };
            const defaults = { ...config.defaults, ...updates.defaults };
            Object.assign(config, updates, { providers, defaults });
        });
    }

    async setDatabaseUrl(url: string): Promise<void> {
        await this.changeSettings(config => {
            config.databaseUrl = url;
            delete config.supabaseUrl;
            delete config.supabaseServiceRoleKey;
        });
    }

    async clearDatabase(): Promise<void> {
        await this.changeSettings(config => {
            delete config.databaseUrl;
            delete config.supabaseUrl;
            delete config.supabaseServiceRoleKey;
        });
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
        await this.keys.withStoreLock(async store => {
            this.config = null;
            const current = await this.load();
            const oldEndpoint = current.providers.openai?.endpoint;
            if (provider === 'openai' && endpoint !== undefined &&
                openAIEndpoint(endpoint) !== openAIEndpoint(oldEndpoint) && !apiKey) {
                throw new ConfigError('Provide --api-key when changing the OpenAI-compatible endpoint.');
            }

            const config: Config = { ...current, activeProvider: provider, providers: { ...current.providers } };
            // Transfer the cleanup inventory before cancelling permission to resume.
            await store.remember(current.pendingReset ?? []);
            delete config.pendingReset;
            delete config.pendingResetScope;
            config.providers[provider] = {
                ...current.providers[provider],
                ...(model ? { model } : {}),
                ...(endpoint !== undefined ? { endpoint } : {}),
            };
            if (!apiKey) {
                if (provider !== 'ollama' && !await this.getApiKey(provider, { config, readOnly: true })) {
                    throw new ConfigError(`--api-key is required for ${provider}`);
                }
                return this.save(config);
            }

            config.keyVersions = { ...current.keyVersions, [provider]: randomUUID() };
            const slot = credentialSlot(config, provider);
            const retiring = current.keyVersions?.[provider] || (provider === 'openai' && current.providers.openai?.endpointScopedKey)
                ? credentialSlot(current, provider) : undefined;
            if (retiring) await store.remember([retiring]);
            await store.put(slot, apiKey);
            try {
                await this.save(config);
            } catch (error) {
                await store.remove(slot).catch(() => logger.warn('An unused staged key remains. Check credential storage permissions.'));
                throw error;
            }
            if (retiring) {
                await store.remove(retiring).catch(() => logger.warn('The previous credential could not be removed.'));
            }
        });
    }

    async getApiKey(provider?: AIProvider, options: { readOnly?: boolean; config?: Config } = {}): Promise<string | null> {
        // A request must look up credentials using the same config snapshot as its URL.
        const config = options.config ?? await this.load();
        const targetProvider = provider || config.activeProvider;

        if (!targetProvider) {
            return null;
        }

        if (config.ignoreLegacyKeys && !config.keyVersions?.[targetProvider]) return null;
        return this.keys.getApiKey(credentialSlot(config, targetProvider), { readOnly: options.readOnly });
    }

    /** Check the selection again after reading the key, including preserved legacy keys. */
    async providerSnapshot(readOnly = false): Promise<{ config: Config; apiKey: string | null }> {
        let config = await this.load();
        const provider = config.activeProvider;
        if (!provider || provider === 'ollama' || !AI_PROVIDERS.includes(provider)) {
            return { config, apiKey: null };
        }

        for (let attempt = 0; attempt < 3; attempt++) {
            const apiKey = await this.getApiKey(provider, { config, readOnly });
            this.config = null;
            const latest = await this.load();
            if (latest.activeProvider !== provider) {
                throw new ConfigError('Active provider changed during review. Retry with the new settings.');
            }
            if (credentialSlot(config, provider) === credentialSlot(latest, provider) &&
                config.ignoreLegacyKeys === latest.ignoreLegacyKeys &&
                (provider !== 'openai' || openAIEndpoint(config.providers.openai?.endpoint) === openAIEndpoint(latest.providers.openai?.endpoint))) {
                return { config: latest, apiKey };
            }
            config = latest;
        }
        throw new ConfigError('Provider settings changed repeatedly. Retry once setup finishes.');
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

    async reset(): Promise<boolean> {
        return this.resetCredentials(false);
    }

    async resumeReset(): Promise<boolean> {
        return this.resetCredentials(true);
    }

    private async resetCredentials(resume: boolean): Promise<boolean> {
        return this.keys.withStoreLock(async store => {
            this.config = null;
            let current: Config;
            try {
                current = await this.load();
            } catch (error) {
                // Only explicit reset may replace unreadable settings. Other I/O errors remain fatal.
                if (resume || !(error instanceof ConfigError)) throw error;
                const cause = error.details;
                const denied = cause?.code === 'EACCES' || cause?.code === 'EPERM';
                if (!denied && !(cause instanceof SyntaxError)) throw error;
                logger.warn('Replacing unreadable or malformed settings. Keys identified only by those settings may remain.');
                current = DEFAULT_CONFIG;
            }
            if (resume && (!current.pendingReset || current.activeProvider || current.databaseUrl || current.keyVersions)) {
                throw new ConfigError('No pending reset for these settings. Cleanup stopped.');
            }
            const reset = store.prepareReset();
            if (resume && !current.pendingResetScope) {
                throw new ConfigError('Older reset has no recorded scope. Review current settings and confirm a fresh reset with ownkey config --reset.');
            }
            if (resume && current.pendingResetScope !== reset.scope) {
                throw new ConfigError('Reset path changed. Resume from the original path or confirm a fresh reset with ownkey config --reset.');
            }
            if (!resume) {
                // Include slots created before this home had an account index.
                const previous = AI_PROVIDERS.filter(provider => current.keyVersions?.[provider] ||
                    (provider === 'openai' && current.providers.openai?.endpointScopedKey));
                const slots = previous.map(provider => credentialSlot(current, provider));
                await this.save({ ...structuredClone(DEFAULT_CONFIG), ignoreLegacyKeys: true,
                    pendingResetScope: reset.scope,
                    pendingReset: [...new Set([...(current.pendingReset ?? []), ...slots])] });
            }
            try {
                const pending = await this.load();
                // Keep only slot identifiers independently of the revocable resume marker.
                await store.remember(pending.pendingReset ?? []);
                const checked = await reset.clear();
                if (checked) {
                    await this.save({ ...structuredClone(DEFAULT_CONFIG), ignoreLegacyKeys: true });
                    logger.warn('Older untracked accounts may remain. Check the OS keychain for obsolete ownkey-cli entries.');
                }
                return checked;
            } catch (error) {
                throw new ConfigError('Settings reset. Credential cleanup was interrupted. Some keys may have been deleted. Run ownkey config --resume-reset to finish cleanup.', error);
            }
        });
    }
}

export const configManager = new ConfigManager();
