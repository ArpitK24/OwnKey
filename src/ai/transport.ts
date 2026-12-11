export class EndpointError extends Error {}

export function validateEndpoint(url: string, authenticated: boolean): void {
    let endpoint: URL;
    try {
        endpoint = new URL(url);
    } catch {
        throw new EndpointError('Check the provider endpoint URL.');
    }
    if (endpoint.username || endpoint.password || !['http:', 'https:'].includes(endpoint.protocol)) {
        throw new EndpointError('Use an HTTP or HTTPS provider endpoint without embedded credentials.');
    }
    if (authenticated && endpoint.protocol !== 'https:') {
        throw new EndpointError('Use HTTPS for authenticated requests or unset OLLAMA_API_KEY for keyless local Ollama.');
    }
}

/** Check the actual headers on every attempt, including retries and model discovery. */
export function providerFetch(url: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    const authenticated = ['authorization', 'x-api-key', 'x-goog-api-key'].some(key => headers.has(key));
    validateEndpoint(url, authenticated);
    return fetch(url, authenticated ? { ...init, redirect: 'error' } : init);
}
