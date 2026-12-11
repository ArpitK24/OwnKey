import { providerFetch } from './transport.js';
import type { AnalyzeOptions } from '../types/index.js';
import { AIProvider, type ChatMessage } from './provider.js';
import { logger } from '../utils/logger.js';
import { DEFAULT_MODELS, isOpenAIReasoningModel } from '../config/models.js';

export class OpenAIProvider extends AIProvider {
    private baseUrl: string;

    /**
     * @param endpoint Optional OpenAI-compatible base URL (OpenRouter, Groq, LM Studio, vLLM, ...)
     */
    constructor(apiKey?: string, model?: string, endpoint?: string) {
        super(apiKey, model, endpoint);
        this.baseUrl = (endpoint || 'https://api.openai.com/v1').replace(/\/+$/, '');
    }

    getDefaultModel(): string {
        return DEFAULT_MODELS.openai;
    }

    async testConnection(): Promise<boolean> {
        try {
            const response = await providerFetch(`${this.baseUrl}/models`, {
                headers: {
                    'Authorization': `Bearer ${this.apiKey}`,
                },
            });

            if (!response.ok) {
                logger.debug(`OpenAI connection test failed: ${response.status}`);
                return false;
            }

            return true;
        } catch (error) {
            logger.debug('OpenAI connection test error:', error);
            return false;
        }
    }

    /** Chat Completions body; reasoning-era models take max_completion_tokens and no temperature. */
    private buildBody(system: string, messages: ChatMessage[], reasoning: boolean): Record<string, unknown> {
        const body: Record<string, unknown> = {
            model: this.model,
            messages: [{ role: 'system', content: system }, ...messages],
        };
        if (reasoning) {
            // Reasoning tokens count toward this cap, so leave room beyond the visible answer.
            body.max_completion_tokens = 32000;
        } else {
            body.temperature = 0.3;
            body.max_tokens = 8192;
        }
        return body;
    }

    async chat(system: string, messages: ChatMessage[], options?: AnalyzeOptions): Promise<string> {

        try {
            logger.verbose(`Calling OpenAI (${this.model})...`);

            const response = await providerFetch(`${this.baseUrl}/chat/completions`, {
                method: 'POST',
                signal: options?.signal,
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${this.apiKey}`,
                },
                body: JSON.stringify(this.buildBody(system, messages, isOpenAIReasoningModel(this.model))),
            });
            let res = response;
            if (res.status === 400) {
                // Some OpenAI-compatible models reject max_tokens/temperature; retry once in reasoning shape.
                const text = await res.clone().text();
                if (/max_tokens|temperature|max_completion_tokens|unsupported/i.test(text)) {
                    res = await providerFetch(`${this.baseUrl}/chat/completions`, {
                        method: 'POST',
                        signal: options?.signal,
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${this.apiKey}`,
                        },
                        body: JSON.stringify(this.buildBody(system, messages, !isOpenAIReasoningModel(this.model))),
                    });
                }
            }
            const response2 = res;
            if (!response2.ok) {
                const errorData = await response2.json().catch(() => ({})) as any;
                logger.error('OpenAI API error:', errorData as Error);
                throw new Error(`OpenAI API error: ${errorData.error?.message || response2.statusText}`);
            }

            const data = await response2.json() as any;
            const content = data.choices[0]?.message?.content;

            if (!content) {
                throw new Error('No content in OpenAI response');
            }

            return content;
        } catch (error) {
            logger.error('OpenAI analysis error:', error as Error);
            throw error;
        }
    }

    static async getAvailableModels(apiKey: string): Promise<string[]> {
        try {
            const response = await providerFetch('https://api.openai.com/v1/models', {
                headers: {
                    'Authorization': `Bearer ${apiKey}`,
                },
            });

            if (!response.ok) {
                throw new Error(`Failed to fetch models: ${response.statusText}`);
            }

            const data = await response.json() as any;

            // Filter for GPT models suitable for code analysis
            const models = data.data
                .filter((m: any) =>
                    m.id.includes('gpt') &&
                    !m.id.includes('instruct') &&
                    !m.id.includes('vision')
                )
                .map((m: any) => m.id)
                .sort((a: string, b: string) => b.localeCompare(a, undefined, { numeric: true }));

            return models;
        } catch (error) {
            logger.error('Failed to fetch OpenAI models:', error as Error);
            return [DEFAULT_MODELS.openai, 'gpt-6-astra', 'gpt-6-luna']; // Fallback
        }
    }
}
