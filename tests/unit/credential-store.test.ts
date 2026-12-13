import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeHome } from '../helpers/cli';
import { Encryption } from '../../src/utils/encryption';

const state = vi.hoisted(() => ({ home: '', interrupt: '', readError: '' }));
vi.mock('os', async importOriginal => ({
    ...await importOriginal<typeof import('os')>(), homedir: () => state.home,
}));
vi.mock('fs/promises', async importOriginal => {
    const fs = await importOriginal<typeof import('fs/promises')>();
    return {
        ...fs,
        readFile: async (file: string, encoding: BufferEncoding) => {
            if (state.readError && file.endsWith('config.json')) {
                throw Object.assign(new Error('Simulated read failure'), { code: state.readError });
            }
            return fs.readFile(file, encoding);
        },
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
    state.readError = '';
    state.interrupt = '';
    dir = join(state.home, '.ownkey');
    mkdirSync(dir);
    path = join(dir, 'keys.enc');
    const { KeychainManager } = await import('../../src/config/keychain');
    store = new KeychainManager();
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function expectOfflineReset() {
    expect(readdirSync(dir).sort()).toEqual(['config.json', 'native-accounts.json']);
    const slots = JSON.parse(readFileSync(join(dir, 'native-accounts.json'), 'utf8'));
    expect(slots).toEqual([expect.stringMatching(/^(openai|gemini):[a-f0-9]{64}$/)]);
}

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
    const manager = new ConfigManager(store);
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
    expect(await new ConfigManager(store).getApiKey()).toBe('legacy-key');

    state.interrupt = 'config.json';
    await expect(manager.setProvider('openai', 'replacement', undefined, second)).rejects.toThrow('Failed to save configuration');
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(await new ConfigManager(store).getApiKey()).toBe('legacy-key');

    state.interrupt = '';
    await manager.setProvider('openai', 'replacement', undefined, second);
    expect((await manager.load()).providers.openai?.endpoint).toBe(second);
    expect(await new ConfigManager(store).getApiKey()).toBe('replacement');
    const legacyEndpoint = JSON.parse(readFileSync(configPath, 'utf8')).providers.openai.endpoint;
    expect(new URL(legacyEndpoint).protocol).toBe('ownkey:');
    expect((await new ConfigManager(store).load()).providers.openai?.endpoint).toBe(second);
    expect(await manager.getApiKey('openai', { config: previousConfig })).toBe('legacy-key');

    await manager.reset();
    expect(await store.getApiKey('openai')).toBeNull();
    expectOfflineReset();
});

it.each(['openai', 'gemini', 'anthropic'] as const)('retains the active %s key when a rotation fails to publish', async provider => {
    const { ConfigManager } = await import('../../src/config/manager');
    const manager = new ConfigManager(store);
    await manager.setProvider(provider, 'old');
    state.interrupt = 'config.json';
    await expect(manager.setProvider(provider, 'new')).rejects.toThrow('Failed to save configuration');
    expect(await new ConfigManager(store).getApiKey()).toBe('old');
    state.interrupt = '';
    await manager.setProvider(provider, 'new');
    expect(await new ConfigManager(store).getApiKey()).toBe('new');
});

it('preserves keys when reset cannot publish defaults', async () => {
    const { ConfigManager } = await import('../../src/config/manager');
    const manager = new ConfigManager(store);
    await manager.setProvider('gemini', 'original');
    state.interrupt = 'config.json';
    await expect(manager.reset()).rejects.toThrow('Failed to save configuration');
    expect(await new ConfigManager(store).getApiKey()).toBe('original');
});

it('reports a partial reset and supports retry after a cleanup error', async () => {
    const { ConfigManager } = await import('../../src/config/manager');
    const manager = new ConfigManager(store);
    await manager.setProvider('gemini', 'original');
    const { unlinkSync, rmdirSync } = await import('fs');
    unlinkSync(path);
    mkdirSync(path);
    await expect(manager.reset()).rejects.toThrow('Settings reset. Credential cleanup was interrupted');
    expect((await new ConfigManager(store).load()).activeProvider).toBeUndefined();
    rmdirSync(path);
    expect(await manager.reset()).toBe(false);
    expectOfflineReset();
});

it('serializes reset behind a setup paused just before publishing settings', async () => {
    const { ConfigManager } = await import('../../src/config/manager');
    const setup = new ConfigManager(store);
    const reset = new ConfigManager(store);
    let resume!: () => void;
    let ready!: () => void;
    const paused = new Promise<void>(resolve => { ready = resolve; });
    const released = new Promise<void>(resolve => { resume = resolve; });
    const save = setup.save.bind(setup);
    vi.spyOn(setup, 'save').mockImplementationOnce(async config => {
        ready();
        await released;
        return save(config);
    });
    const setting = setup.setProvider('openai', 'staged');
    await paused;
    const resetting = reset.reset();
    try {
        expect(existsSync(path + '.lock')).toBe(true);
    } finally {
        resume();
    }
    await Promise.all([setting, resetting]);
    expect((await new ConfigManager(store).load()).activeProvider).toBeUndefined();
    expectOfflineReset();
});

it.each(['gemini', 'anthropic'] as const)('blocks old clients from selecting a legacy %s account after rotation', async provider => {
    const { ConfigManager } = await import('../../src/config/manager');
    const manager = new ConfigManager(store);
    await store.setApiKey(provider, 'legacy');
    await manager.setProvider(provider, 'replacement');
    const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    expect(disk.activeProvider).toBeUndefined();
    expect(await new ConfigManager(store).getApiKey()).toBe('replacement');
});

it('refreshes endpoint and key together when a review holds a retired version', async () => {
    const { ConfigManager } = await import('../../src/config/manager');
    const reader = new ConfigManager(store);
    const writer = new ConfigManager(store);
    await writer.setProvider('openai', 'first', 'model-a', 'https://first.example');
    await reader.load();
    await writer.setProvider('openai', 'second', 'model-b', 'https://second.example');
    const { config, apiKey } = await reader.providerSnapshot();
    expect(config.providers.openai?.endpoint).toBe('https://second.example');
    expect(apiKey).toBe('second');
    await writer.setProvider('openai', 'third');
    expect((await reader.providerSnapshot()).apiKey).toBe('third');
});

it('keeps a live writer protected while another client waits for its lock', async () => {
    const { KeychainManager } = await import('../../src/config/keychain');
    const other = new KeychainManager();
    let running = false;
    let contender: Promise<void> | undefined;
    await store.withStoreLock(async () => {
        contender = other.withStoreLock(async () => { running = true; });
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(running).toBe(false);
    });
    await contender;
    expect(running).toBe(true);
});

it('refreshes a cached legacy account after rotation and refuses it after reset', async () => {
    const { ConfigManager } = await import('../../src/config/manager');
    const writer = new ConfigManager(store);
    const reader = new ConfigManager(store);
    const second = new ConfigManager(store);
    await store.setApiKey('gemini', 'legacy');
    await writer.save({ ...await writer.load(), activeProvider: 'gemini' });
    await reader.load();
    await second.load();
    await writer.setProvider('gemini', 'replacement');
    expect((await reader.providerSnapshot()).apiKey).toBe('replacement');
    await writer.reset();
    await store.setApiKey('gemini', 'retained');
    await expect(second.providerSnapshot()).rejects.toThrow('Active provider changed');
});

it('refuses to resume a failed cleanup after new setup or database changes', async () => {
    const { ConfigManager } = await import('../../src/config/manager');
    const { rmdirSync } = await import('fs');
    const manager = new ConfigManager(store);
    for (const change of ['provider', 'database']) {
        mkdirSync(path);
        await expect(manager.reset()).rejects.toThrow('Credential cleanup was interrupted');
        rmdirSync(path);
        if (change === 'provider') await manager.setProvider('gemini', 'new');
        else await manager.setDatabaseUrl('postgres://example/db');
        await expect(manager.resumeReset()).rejects.toThrow('No pending reset');
        if (change === 'provider') {
            expect(await manager.getApiKey()).toBe('new');
            await manager.reset();
        } else expect((await manager.load()).databaseUrl).toBe('postgres://example/db');
    }
});

it.runIf(process.platform === 'linux').each(['legacy hostname', 'other PID namespace'])('preserves locks from %s', async kind => {
    const { createHash } = await import('crypto');
    const { hostname } = await import('os');
    const identity = kind === 'legacy hostname' ? hostname() : JSON.stringify([
        hostname(), readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), 'pid:[1234567]',
    ]);
    const host = createHash('sha256').update(identity).digest('hex').slice(0, 24);
    const marker = join(path + '.lock', host + '-2147483647-' + 'a'.repeat(32));
    mkdirSync(marker, { recursive: true });
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValueOnce(now).mockReturnValue(now + 6000);
    await expect(store.withStoreLock(async () => true)).rejects.toThrow('busy');
    expect(existsSync(marker)).toBe(true);
});

it.each(['EACCES', 'EPERM'])('allows only confirmed reset to replace unreadable settings (%s)', async code => {
    const { ConfigManager } = await import('../../src/config/manager');
    const manager = new ConfigManager(store);
    await manager.setProvider('gemini', 'original');
    const file = join(dir, 'config.json');
    const before = readFileSync(file);
    state.readError = code;
    await expect(manager.resumeReset()).rejects.toThrow('Failed to load');
    expect(readFileSync(file)).toEqual(before);
    expect(existsSync(path)).toBe(true);
    state.interrupt = 'config.json';
    await expect(manager.reset()).rejects.toThrow('Failed to save');
    expect(existsSync(path)).toBe(true);
    state.interrupt = '';
    expect(await manager.reset()).toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8')).ignoreLegacyKeys).toBe(true);
    expect(existsSync(path)).toBe(false);
});

it('preserves credentials on unrelated settings I/O failures', async () => {
    const { ConfigManager } = await import('../../src/config/manager');
    const manager = new ConfigManager(store);
    await manager.setProvider('gemini', 'original');
    state.readError = 'EIO';
    await expect(manager.reset()).rejects.toThrow('Failed to load');
    state.readError = '';
    expect(await new ConfigManager(store).getApiKey()).toBe('original');
});
