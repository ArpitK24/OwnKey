import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, unlinkSync } from 'fs';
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
        async findCredentials() { throw new Error('Unexpected service-wide credential read'); },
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

it('uses the same native credentials through a symlink and its physical path', async () => {
    vi.stubEnv('OWNKEY_NO_KEYCHAIN', '');
    const { symlinkSync } = await import('fs');
    const { ConfigManager } = await import('../../src/config/manager');
    const { KeychainManager } = await import('../../src/config/keychain');
    const physical = makeHome();
    const alias = join(makeHome(), 'alias');
    symlinkSync(physical, alias, 'junction');
    state.home = alias;
    const a = new ConfigManager(new KeychainManager());
    await a.setProvider('gemini', 'linked');
    state.home = physical;
    const b = new ConfigManager(new KeychainManager());
    expect(await b.getApiKey()).toBe('linked');
    await b.reset();
    expect([...state.accounts.values()]).not.toContain('linked');
});

it('cleans configured slots created before the native account index existed', async () => {
    vi.stubEnv('OWNKEY_NO_KEYCHAIN', '');
    state.home = makeHome();
    const { ConfigManager } = await import('../../src/config/manager');
    const { KeychainManager } = await import('../../src/config/keychain');
    const manager = new ConfigManager(new KeychainManager());
    await manager.setProvider('gemini', 'pre-index');
    unlinkSync(join(state.home, '.ownkey', 'native-accounts.json'));
    expect(await manager.reset()).toBe(true);
    expect([...state.accounts.values()]).not.toContain('pre-index');
});
