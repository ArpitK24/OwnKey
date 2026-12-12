import { afterEach, expect, it, vi } from 'vitest';
import { existsSync } from 'fs';
import { join } from 'path';
import { makeHome } from '../helpers/cli';

const state = vi.hoisted(() => ({ home: '', accounts: new Map<string, string>(), locked: false }));
vi.mock('os', async importOriginal => ({
    ...await importOriginal<typeof import('os')>(), homedir: () => state.home,
}));
vi.mock('keytar', () => ({
    default: {
        async setPassword(_service: string, account: string, password: string) {
            state.locked = existsSync(join(state.home, '.ownkey', 'keys.enc.lock'));
            state.accounts.set(account, password);
        },
        async getPassword(_service: string, account: string) { return state.accounts.get(account); },
        async findCredentials() { return Array.from(state.accounts.keys(), account => ({ account })); },
        async deletePassword(_service: string, account: string) { return state.accounts.delete(account); },
    },
}));

afterEach(() => { vi.unstubAllEnvs(); });

it('locks native setup and clears only home-owned accounts during reset', async () => {
    vi.stubEnv('OWNKEY_NO_KEYCHAIN', '');
    state.home = makeHome();
    const { ConfigManager } = await import('../../src/config/manager');
    const manager = new ConfigManager();
    state.accounts.set('openai-api-key', 'legacy');
    state.accounts.set('other', 'unrelated');
    await manager.setProvider('openai', 'first');
    await manager.setProvider('gemini', 'second');
    await manager.setProvider('anthropic', 'third');
    expect(state.locked).toBe(true);
    expect(await manager.getApiKey()).toBe('third');
    expect(state.accounts.size).toBe(5);
    expect(await manager.reset()).toBe(true);
    expect([...state.accounts.keys()]).toEqual(['openai-api-key', 'other']);
    expect(await manager.getApiKey('openai')).toBeNull();
});

it('preserves the other home’s key when both homes share the OS keychain', async () => {
    vi.stubEnv('OWNKEY_NO_KEYCHAIN', '');
    const { ConfigManager } = await import('../../src/config/manager');
    const { KeychainManager } = await import('../../src/config/keychain');
    const first = makeHome();
    const second = makeHome();
    state.home = first;
    const a = new ConfigManager(new KeychainManager());
    await a.setProvider('gemini', 'first');
    state.home = second;
    const b = new ConfigManager(new KeychainManager());
    await b.setProvider('gemini', 'second');
    state.home = first;
    await a.reset();
    state.home = second;
    expect(await b.getApiKey()).toBe('second');
});
