import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeHome } from '../helpers/cli';
import { Encryption } from '../../src/utils/encryption';

const state = vi.hoisted(() => ({ home: '', interrupt: '' }));
vi.mock('os', async importOriginal => ({
    ...await importOriginal<typeof import('os')>(), homedir: () => state.home,
}));
vi.mock('fs/promises', async importOriginal => {
    const fs = await importOriginal<typeof import('fs/promises')>();
    return {
        ...fs,
        rename: async (from: string, to: string) => {
            if (state.interrupt && to.endsWith(state.interrupt)) throw new Error('Simulated interruption');
            await fs.rename(from, to);
        },
    };
});

const legacy = 'ownkey-local-encryption-key';
let dir: string;
let path: string;
let store: import('../../src/config/keychain').KeychainManager;
beforeEach(async () => {
    vi.stubEnv('OWNKEY_NO_KEYCHAIN', '1');
    state.home = makeHome();
    state.interrupt = '';
    dir = join(state.home, '.ownkey');
    mkdirSync(dir);
    path = join(dir, 'keys.enc');
    const { KeychainManager } = await import('../../src/config/keychain');
    store = new KeychainManager();
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('retains the last valid encrypted store when replacing it fails', async () => {
    await store.setApiKey('openai', 'original');
    const before = readFileSync(path);
    state.interrupt = 'keys.enc';
    await expect(store.setApiKey('openai', 'updated')).rejects.toThrow('interruption');
    expect(readFileSync(path)).toEqual(before);
    expect(await store.getApiKey('openai')).toBe('original');
    expect(readdirSync(dir).sort()).toEqual(['keys.enc', 'master.key']);
});

it('does not overwrite an unreadable store during a mutation', async () => {
    writeFileSync(path, 'corrupt');
    await expect(store.setApiKey('gemini', 'new')).rejects.toThrow('Cannot decrypt');
    await expect(store.deleteApiKey('openai')).rejects.toThrow('Cannot decrypt');
    expect(readFileSync(path, 'utf8')).toBe('corrupt');
});

it('preserves concurrent updates during first-time master key creation', async () => {
    await Promise.all([store.setApiKey('gemini', 'one'), store.setApiKey('openai', 'two')]);
    expect(await store.getApiKey('gemini')).toBe('one');
    expect(await store.getApiKey('openai')).toBe('two');
});

it('keeps legacy reads side-effect free on request and upgrades regular reads', async () => {
    const original = await Encryption.encrypt(JSON.stringify({ openai: 'old' }), legacy);
    writeFileSync(path, original);
    expect(await store.getApiKey('openai', { readOnly: true })).toBe('old');
    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(existsSync(join(dir, 'master.key'))).toBe(false);
    expect(await store.getApiKey('openai')).toBe('old');
    expect(readFileSync(path, 'utf8')).not.toBe(original);
    expect(await store.getApiKey('openai')).toBe('old');
});

it('rechecks legacy data when an update and deletion finish before migration', async () => {
    writeFileSync(path, await Encryption.encrypt(JSON.stringify({ openai: 'old', gemini: 'remove' }), legacy));
    const decrypt = Encryption.decrypt.bind(Encryption);
    vi.spyOn(Encryption, 'decrypt').mockImplementationOnce(async (data, password) => {
        const result = await decrypt(data, password);
        await store.setApiKey('openai', 'updated');
        await store.deleteApiKey('gemini');
        return result;
    });
    expect(await store.getApiKey('openai')).toBe('updated');
    expect(await store.getApiKey('gemini')).toBeNull();
});

it('keeps OpenAI keys paired with their endpoints through failed writes and config changes', async () => {
    const { ConfigManager } = await import('../../src/config/manager');
    const { keychainManager } = await import('../../src/config/keychain');
    vi.spyOn(keychainManager, 'getApiKey').mockImplementation(store.getApiKey.bind(store));
    vi.spyOn(keychainManager, 'setApiKey').mockImplementation(store.setApiKey.bind(store));
    vi.spyOn(keychainManager, 'clearApiKeys').mockImplementation(store.clearApiKeys.bind(store));
    const manager = new ConfigManager();
    const first = 'https://first.example/v1';
    const second = 'https://second.example/v1';
    await store.setApiKey('openai', 'legacy-key');
    await manager.save({ ...await manager.load(), activeProvider: 'openai', providers: { openai: { endpoint: first } } });
    expect(await manager.getApiKey()).toBe('legacy-key');
    const configPath = join(dir, 'config.json');
    const before = readFileSync(configPath, 'utf8');
    const previousConfig = await manager.load();

    await expect(manager.setProvider('openai', undefined, undefined, second)).rejects.toThrow('--api-key');
    state.interrupt = 'keys.enc';
    await expect(manager.setProvider('openai', 'replacement', undefined, second)).rejects.toThrow('interruption');
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect((await manager.load()).providers.openai?.endpoint).toBe(first);
    expect(await new ConfigManager().getApiKey()).toBe('legacy-key');

    state.interrupt = 'config.json';
    await expect(manager.setProvider('openai', 'replacement', undefined, second)).rejects.toThrow('Failed to save configuration');
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(await new ConfigManager().getApiKey()).toBe('legacy-key');

    state.interrupt = '';
    await manager.setProvider('openai', 'replacement', undefined, second);
    expect((await manager.load()).providers.openai?.endpoint).toBe(second);
    expect(await new ConfigManager().getApiKey()).toBe('replacement');
    expect(await manager.getApiKey('openai', { config: previousConfig })).toBe('legacy-key');

    await manager.reset();
    expect(await store.getApiKey('openai')).toBeNull();
    expect(readdirSync(dir)).toEqual(['config.json']);
});
