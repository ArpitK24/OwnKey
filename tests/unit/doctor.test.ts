import { afterEach, describe, expect, it, vi } from 'vitest';
import { probe } from '../../src/ai/diagnostics';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('provider metadata probes', () => {
    it.each([
        ['openai', 'https://custom.test/v1/models', { data: [{ id: 'coder' }] }, 'Authorization', 'Bearer sample'],
        ['anthropic', 'https://api.anthropic.com/v1/models', { data: [{ id: 'coder' }] }, 'x-api-key', 'sample'],
        ['gemini', 'https://generativelanguage.googleapis.com/v1/models', { models: [{ name: 'models/coder' }] }, 'x-goog-api-key', 'sample'],
        ['ollama', 'https://custom.test/v1/api/tags', { models: [{ name: 'coder:latest' }] }, 'Authorization', 'Bearer sample'],
    ] as const)('only uses a metadata GET for %s', async (name, url, payload, header, value) => {
        vi.stubEnv('OLLAMA_API_KEY', 'sample');
        const request = vi.fn().mockResolvedValue(Response.json(payload));
        vi.stubGlobal('fetch', request);
        expect((await probe(name, 'coder', 'sample', 'https://custom.test/v1/')).status).toBe('pass');
        expect(request).toHaveBeenCalledTimes(1);
        const [target, options] = request.mock.calls[0];
        expect(target).toBe(url);
        expect(options.headers[header]).toBe(value);
        expect(options.method ?? 'GET').toBe('GET');
        expect(options.body).toBeUndefined();
        expect(options.redirect).toBe('error');
        expect(options.signal).toBeDefined();
    });

    it.each([[401, 'fail'], [403, 'fail'], [429, 'warn'], [404, 'warn'], [503, 'fail']])('handles %i without exposing errors', async (code, expected) => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('secret', { status: Number(code) })));
        const check = await probe('openai', 'model', 'secret');
        expect(check.status).toBe(expected);
        expect(check.message).not.toContain('secret');
    });

    it('handles missing local models, partial cloud lists and network failures', async () => {
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(Response.json({ models: [] }))
            .mockResolvedValueOnce(Response.json({ data: [] }))
            .mockRejectedValueOnce(new Error('secret')));
        expect((await probe('ollama', 'model', '')).status).toBe('fail');
        expect((await probe('anthropic', 'model', 'secret')).status).toBe('warn');
        const check = await probe('gemini', 'model', 'secret');
        expect(check.status).toBe('fail');
        expect(check.message).not.toContain('secret');
    });
});

import { OpenAIProvider } from '../../src/ai/openai';
import { OllamaProvider } from '../../src/ai/ollama';

it('blocks credentials before the first HTTP request in Doctor and reviews', async () => {
    vi.stubEnv('OLLAMA_API_KEY', 'sample');
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const url = 'http://example.test';
    for (const name of ['openai', 'ollama'] as const) {
        expect(await probe(name, 'model', 'sample', url)).toMatchObject({ status: 'fail', message: expect.stringContaining('HTTPS') });
    }
    for (const provider of [new OpenAIProvider('sample', 'model', url), new OllamaProvider(undefined, 'model', url)]) {
        expect(await provider.testConnection()).toBe(false);
        await expect(provider.chat('system', [{ role: 'user', content: 'test' }])).rejects.toThrow(/HTTPS/);
    }
    expect(await OllamaProvider.getAvailableModels(url)).toEqual([]);
    expect(await OllamaProvider.isOllamaRunning(url)).toBe(false);
    expect(request).not.toHaveBeenCalled();
});
