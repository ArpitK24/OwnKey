import { expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeHome, ownkey } from '../helpers/cli';
import { startMockOllama } from '../helpers/mock-ollama';

it('reports a locked reset as unsuccessful and keeps the existing config and keys', async () => {
    const home = makeHome();
    const dir = join(home, '.ownkey');
    const configured = await ownkey(['config', '--provider', 'gemini', '--api-key', 'test-key'], { home });
    expect(configured.code, configured.out).toBe(0);
    const config = readFileSync(join(dir, 'config.json'));
    const encrypted = readFileSync(join(dir, 'keys.enc'));
    mkdirSync(join(dir, 'keys.enc.lock'));

    const reset = await ownkey(['config', '--reset', '--yes'], { home });
    expect(reset.code, reset.out).toBe(1);
    expect(reset.out).toContain('Credential store busy');
    expect(reset.out).not.toContain('stored API keys reset');
    expect(readFileSync(join(dir, 'config.json'))).toEqual(config);
    expect(readFileSync(join(dir, 'keys.enc'))).toEqual(encrypted);
});

it('explicitly resets an unreadable store and allows provider setup to work again', async () => {
    const home = makeHome();
    const dir = join(home, '.ownkey');
    mkdirSync(dir);
    writeFileSync(join(dir, 'keys.enc'), 'unreadable ciphertext');
    writeFileSync(join(dir, 'keys.json'), JSON.stringify({ gemini: 'old-fallback' }));

    const reset = await ownkey(['config', '--reset', '--yes'], { home });
    expect(reset.code, reset.out).toBe(0);
    expect(reset.out).toContain('stored API keys reset');
    expect(existsSync(join(dir, 'keys.enc'))).toBe(false);
    expect(existsSync(join(dir, 'keys.json'))).toBe(false);
    const configured = await ownkey(['config', '--provider', 'gemini', '--api-key', 'test-key'], { home });
    expect(configured.code, configured.out).toBe(0);
});

it('runs keyless Ollama even with unreadable cloud credentials', async () => {
    const home = makeHome();
    const cwd = join(home, 'project');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'example.js'), 'export const answer = 42;');
    const mock = await startMockOllama();
    try {
        const setup = await ownkey(['config', '--provider', 'ollama', '--endpoint', mock.url, '--model', 'mock-coder'], { home });
        expect(setup.code, setup.out).toBe(0);
        const store = join(home, '.ownkey', 'keys.enc');
        writeFileSync(store, 'unreadable ciphertext');

        const result = await ownkey(['suggest'], { home, cwd });
        expect(result.code, result.out).toBe(0);
        expect(mock.state.requests.length).toBeGreaterThan(0);
        expect(readFileSync(store, 'utf8')).toBe('unreadable ciphertext');
    } finally {
        await mock.close();
    }
});
