import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, unlinkSync, writeFileSync } from 'fs';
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

afterEach(() => { state.accounts.clear(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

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

async function openHome(offline = false) {
    vi.resetModules();
    vi.stubEnv('OWNKEY_NO_KEYCHAIN', offline ? '1' : '');
    const { ConfigManager } = await import('../../src/config/manager');
    const { KeychainManager } = await import('../../src/config/keychain');
    const keys = new KeychainManager();
    return { keys, manager: new ConfigManager(keys) };
}

it('removes pre-index provider accounts without touching shared names', async () => {
    state.home = makeHome();
    const { keys, manager } = await openHome();
    state.accounts.set('gemini-api-key', 'shared');
    await keys.setApiKey('gemini', 'old-local');
    unlinkSync(join(state.home, '.ownkey', 'native-accounts.json'));
    expect(await manager.reset()).toBe(true);
    expect([...state.accounts.values()]).not.toContain('old-local');
    expect(state.accounts.get('gemini-api-key')).toBe('shared');
});

it('warns about unverifiable older accounts without enumerating passwords', async () => {
    state.home = makeHome();
    const { keys, manager } = await openHome();
    const { logger } = await import('../../src/utils/logger');
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await keys.setApiKey(`gemini:${'a'.repeat(64)}`, 'unreferenced');
    unlinkSync(join(state.home, '.ownkey', 'native-accounts.json'));
    await manager.reset();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('untracked'));
    warning.mockRestore();
});

it.each(['database', 'provider'])('keeps cleanup identifiers after offline reset and new %s settings', async change => {
    state.home = makeHome();
    const { manager } = await openHome();
    await manager.setProvider('gemini', 'older');
    unlinkSync(join(state.home, '.ownkey', 'native-accounts.json'));
    const offline = (await openHome(true)).manager;
    expect(await offline.reset()).toBe(false);
    if (change === 'database') await offline.setDatabaseUrl('postgres://example/db');
    else await offline.setProvider('gemini', 'replacement');
    const online = (await openHome()).manager;
    await expect(online.resumeReset()).rejects.toThrow('No pending reset');
    expect([...state.accounts.values()]).toContain('older');
    expect(await online.reset()).toBe(true);
    expect([...state.accounts.values()]).not.toContain('older');
});

it('keeps settings and credentials together when a directory alias moves', async () => {
    const { symlinkSync, renameSync, readFileSync } = await import('fs');
    const original = makeHome();
    const replacement = makeHome();
    state.home = replacement;
    const other = (await openHome()).manager;
    await other.setProvider('gemini', 'keep-this');
    const file = join(replacement, '.ownkey', 'config.json');
    const before = readFileSync(file);
    const alias = join(makeHome(), 'alias');
    symlinkSync(original, alias, 'junction');
    state.home = alias;
    const { manager } = await openHome();
    await manager.setProvider('gemini', 'remove-this');
    renameSync(alias, alias + '-old');
    symlinkSync(replacement, alias, 'junction');
    await manager.reset();
    expect(readFileSync(file)).toEqual(before);
    expect(await other.getApiKey()).toBe('keep-this');
    expect([...state.accounts.values()]).not.toContain('remove-this');
    state.home = original;
    expect((await (await openHome()).manager.load()).activeProvider).toBeUndefined();
});

it('recovers offline cleanup identifiers even if settings become unreadable JSON', async () => {
    state.home = makeHome();
    const { manager } = await openHome();
    await manager.setProvider('gemini', 'offline-legacy');
    const dir = join(state.home, '.ownkey');
    unlinkSync(join(dir, 'native-accounts.json'));
    expect(await (await openHome(true)).manager.reset()).toBe(false);
    writeFileSync(join(dir, 'config.json'), '{broken');
    const online = (await openHome()).manager;
    await expect(online.resumeReset()).rejects.toThrow('Failed to load configuration');
    expect([...state.accounts.values()]).toContain('offline-legacy');
    expect(await online.reset()).toBe(true);
    expect([...state.accounts.values()]).not.toContain('offline-legacy');
});

it('rejects a newly introduced alias on resume and permits the original home', async () => {
    const { symlinkSync, readFileSync } = await import('fs');
    const { createHash } = await import('crypto');
    const home = makeHome();
    const alias = join(makeHome(), 'alias');
    const legacy = createHash('sha256').update(join(alias, '.ownkey', 'keys.enc')).digest('hex') + ':gemini-api-key';
    state.accounts.set(legacy, 'another-installation');
    state.home = home;
    await (await openHome()).manager.setProvider('gemini', 'original');
    expect(await (await openHome(true)).manager.reset()).toBe(false);
    const file = join(home, '.ownkey', 'config.json');
    const before = readFileSync(file);
    symlinkSync(home, alias, 'junction');
    state.home = alias;
    await expect((await openHome()).manager.resumeReset()).rejects.toThrow('original path');
    expect(readFileSync(file)).toEqual(before);
    expect([...state.accounts.values()]).toContain('original');
    expect(state.accounts.get(legacy)).toBe('another-installation');
    state.home = home;
    expect(await (await openHome()).manager.resumeReset()).toBe(true);
    expect([...state.accounts.values()]).toEqual(['another-installation']);
});

it('resumes through the originally confirmed alias and clears its legacy account', async () => {
    const { symlinkSync } = await import('fs');
    const { createHash } = await import('crypto');
    state.home = join(makeHome(), 'alias');
    symlinkSync(makeHome(), state.home, 'junction');
    const legacy = createHash('sha256').update(join(state.home, '.ownkey', 'keys.enc')).digest('hex') + ':gemini-api-key';
    state.accounts.set(legacy, 'known');
    expect(await (await openHome(true)).manager.reset()).toBe(false);
    expect(await (await openHome()).manager.resumeReset()).toBe(true);
    expect(state.accounts.has(legacy)).toBe(false);
});

it('requires a fresh confirmation for a legacy pending reset with no recorded scope', async () => {
    state.home = makeHome();
    await (await openHome()).manager.setProvider('gemini', 'keep-until-confirmed');
    writeFileSync(join(state.home, '.ownkey', 'config.json'), JSON.stringify({ ignoreLegacyKeys: true, pendingReset: [] }));
    const { manager } = await openHome();
    await expect(manager.resumeReset()).rejects.toThrow('confirm');
    expect([...state.accounts.values()]).toContain('keep-until-confirmed');
    expect(await manager.reset()).toBe(true);
    expect(state.accounts.size).toBe(0);
});

it('keeps new reset authorization invisible to older resume commands', async () => {
    const { readFileSync } = await import('fs');
    state.home = makeHome();
    await (await openHome()).manager.setProvider('gemini', 'test-key');
    expect(await (await openHome(true)).manager.reset()).toBe(false);
    const file = join(state.home, '.ownkey', 'config.json');
    const record = JSON.parse(readFileSync(file, 'utf8'));
    // Both older CLIs require pendingReset to be truthy before deleting keys.
    expect(record).not.toHaveProperty('pendingReset');
    expect(record).not.toHaveProperty('pendingResetScope');
    expect(record.scopedReset).toEqual({
        version: 2, scope: expect.stringMatching(/^[a-f0-9]{64}$/),
        slots: [expect.stringMatching(/^gemini:[a-f0-9]{64}$/)],
    });
    expect(await (await openHome()).manager.resumeReset()).toBe(true);
    expect(state.accounts.size).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('scopedReset');
});

it('can finish a previous scoped reset only through its original path', async () => {
    const { readFileSync, symlinkSync } = await import('fs');
    const home = makeHome();
    state.home = home;
    await (await openHome()).manager.setProvider('gemini', 'old-scoped');
    await (await openHome(true)).manager.reset();
    const file = join(home, '.ownkey', 'config.json');
    const { scopedReset, ...settings } = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...settings, pendingReset: scopedReset.slots, pendingResetScope: scopedReset.scope }));
    state.home = join(makeHome(), 'alias');
    symlinkSync(home, state.home, 'junction');
    await expect((await openHome()).manager.resumeReset()).rejects.toThrow('original path');
    expect([...state.accounts.values()]).toContain('old-scoped');
    state.home = home;
    expect(await (await openHome()).manager.resumeReset()).toBe(true);
    expect(state.accounts.size).toBe(0);
});

it.each(['unknown version', 'invalid slots', 'missing scope', 'mixed records'])('refuses %s before cleanup', async kind => {
    const { readFileSync } = await import('fs');
    state.home = makeHome();
    await (await openHome()).manager.setProvider('gemini', 'keep');
    await (await openHome(true)).manager.reset();
    const file = join(state.home, '.ownkey', 'config.json');
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    if (kind === 'unknown version') settings.scopedReset.version++;
    if (kind === 'invalid slots') settings.scopedReset.slots = ['bad'];
    if (kind === 'missing scope') delete settings.scopedReset.scope;
    if (kind === 'mixed records') settings.pendingReset = [];
    const before = JSON.stringify(settings);
    writeFileSync(file, before);
    await expect((await openHome()).manager.resumeReset()).rejects.toThrow('Failed to load');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect([...state.accounts.values()]).toContain('keep');
});
