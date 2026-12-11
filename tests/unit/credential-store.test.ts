import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeHome } from '../helpers/cli';
import { Encryption } from '../../src/utils/encryption';

const state = vi.hoisted(() => ({ home: '', interrupt: false }));
vi.mock('os', async importOriginal => ({
    ...await importOriginal<typeof import('os')>(), homedir: () => state.home,
}));
vi.mock('fs/promises', async importOriginal => {
    const fs = await importOriginal<typeof import('fs/promises')>();
    return {
        ...fs,
        rename: async (from: string, to: string) => {
            if (state.interrupt && to.endsWith('keys.enc')) throw new Error('Simulated interruption');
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
    state.interrupt = false;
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
    state.interrupt = true;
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
