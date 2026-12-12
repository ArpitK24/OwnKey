import { EndpointError, providerFetch, validateEndpoint } from './transport.js';
import { configManager } from '../config/manager.js';
import { AI_PROVIDERS, type AIProvider } from '../types/index.js';
import { ollamaHeaders } from './ollama.js';
import { AIProviderFactory } from './factory.js';

export interface Check {
    status: 'pass' | 'warn' | 'fail' | 'skipped';
    message: string;
}

// A metadata request only. Never send prompts, source code or credentials on redirects.
export async function probe(provider: AIProvider, model: string, key: string, endpoint?: string): Promise<Check> {
    let url: string;
    let headers: Record<string, string>;
    switch (provider) {
        case 'ollama':
            url = (endpoint || 'http://localhost:11434').replace(/\/+$/, '') + '/api/tags';
            headers = ollamaHeaders();
            break;
        case 'openai':
            url = (endpoint || 'https://api.openai.com/v1').replace(/\/+$/, '') + '/models';
            headers = { Authorization: 'Bearer ' + key };
            break;
        case 'anthropic':
            url = 'https://api.anthropic.com/v1/models';
            headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
            break;
        case 'gemini':
            url = 'https://generativelanguage.googleapis.com/v1/models';
            headers = { 'x-goog-api-key': key };
            break;
    }
    try {
        const response = await providerFetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
        if (!response.ok) {
            await response.body?.cancel();
            const code = response.status;
            if (code === 401 || code === 403) return { status: 'fail', message: 'Model list denied. Check the key and its permissions.' };
            if (code === 429) return { status: 'warn', message: 'Rate limited. Retry later.' };
            if (code === 404 || code === 405) return { status: 'warn', message: 'Model listing unavailable. Check the endpoint.' };
            return { status: 'fail', message: 'Provider returned HTTP ' + code + '. Check the endpoint and service.' };
        }
        const body = await response.json() as { models?: unknown; data?: unknown };
        const items = provider === 'ollama' || provider === 'gemini' ? body?.models : body?.data;
        if (!Array.isArray(items)) return { status: 'fail', message: 'Unexpected model list. Check the endpoint.' };
        const found = items.some(item => {
            const id = item?.id ?? item?.name ?? item?.model;
            return id === model || (provider === 'gemini' && id === 'models/' + model)
                || (provider === 'ollama' && id === model + ':latest');
        });
        if (found) return { status: 'pass', message: 'Configured model listed.' };
        return provider === 'ollama'
            ? { status: 'fail', message: 'Model unavailable. Check the model name or run ollama pull <model>.' }
            : { status: 'warn', message: 'Model absent from the first page. Check the model name or alias.' };
    } catch (error) {
        if (error instanceof EndpointError) return { status: 'fail', message: error.message };
        return { status: 'fail', message: 'Could not read model list. Check connectivity, endpoint and service.' };
    }
}

export async function diagnoseProvider(offline: boolean): Promise<Check> {
    try {
        const config = await configManager.load();
        const name = config.activeProvider;
        if (!name || !AI_PROVIDERS.includes(name)) return { status: 'fail', message: 'Choose a provider with ownkey config --provider <name>.' };
        const key = name === 'ollama' ? '' : await configManager.getApiKey(name, { readOnly: true, config });
        if (name !== 'ollama' && !key?.trim()) return { status: 'fail', message: 'Missing key. Run ownkey config --provider ' + name };
        const settings = config.providers[name];
        const model = settings?.model || AIProviderFactory.getRecommendedModel(name);
        const endpoint = name === 'ollama' || name === 'openai' ? config.providers[name]?.endpoint : undefined;
        if (name === 'ollama') validateEndpoint(endpoint || 'http://localhost:11434', !!ollamaHeaders().Authorization);
        if (name === 'openai' && endpoint) validateEndpoint(endpoint, true);
        const check: Check = offline ? { status: 'skipped', message: 'Configured locally. Connectivity skipped offline.' }
            : await probe(name, model, key ?? '', endpoint);
        return { ...check, message: name + ' · ' + check.message };
    } catch (error) {
        if (error instanceof EndpointError) return { status: 'fail', message: error.message };
        return { status: 'fail', message: 'Check provider settings and credentials with ownkey config.' };
    }
}
