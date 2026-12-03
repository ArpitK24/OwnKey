import { describe, it, expect } from 'vitest';
import { evidence, parseVerdicts, verifyFindings } from '../../src/core/review/verify';
import type { AIProvider } from '../../src/ai/provider';
import { newFilesIn } from '../../src/core/review/run';

const fake = (reply: string | Error) =>
    ({
        chat: async () => {
            if (reply instanceof Error) throw reply;
            return reply;
        },
    }) as any;
const s = (content: string, line = 2) => ({ type: 'bug', severity: 'high', content, filePath: 'a.js', rationale: '', diff: '', line }) as any;

describe('double check', () => {
    it('shows numbered code around the line', () => {
        expect(evidence(['a', 'b', 'c'], 2, 1)).toBe('    1   a\n    2 > b\n    3   c');
        expect(evidence(undefined, 2)).toBe('(file not available)');
        expect(evidence(['a'], 99, 1)).toBe('    1 > a');
    });

    it('reads verdicts and ignores bad indexes', () => {
        expect(parseVerdicts('{"verdicts":[{"index":0,"verdict":"rejected","reason":"no"},{"index":7,"verdict":"rejected"}]}', 2)).toEqual([{ index: 0, status: 'rejected', reason: 'no' }]);
        expect(parseVerdicts('nonsense', 2)).toBeUndefined();
    });

    it('records confirmed, rejected, and missing verdicts in a partial response', async () => {
        const rejected: string[] = [];
        const reply = JSON.stringify({
            verdicts: [
                { index: 0, verdict: 'rejected', reason: 'not there' },
                { index: 1, verdict: 'confirmed' },
            ],
        });
        const out = await verifyFindings(fake(reply), [s('fake'), s('real'), s('missing')], () => ['x', 'y'], (f, why) => rejected.push(`${f.content}: ${why}`));
        expect(out.map((f) => f.verification)).toEqual(['rejected', 'confirmed', 'unverified']);
        expect(rejected).toEqual(['fake: not there']);
    });

    it('ignores malformed indexes and ambiguous verdicts', () => {
        const reply = JSON.stringify({
            verdicts: [
                { index: null, verdict: 'confirmed' },
                { index: 0, verdict: 'confirmation pending' },
                { index: 1, verdict: 'confirmed' },
                { index: 1, verdict: 'rejected' },
            ],
        });
        expect(parseVerdicts(reply, 2)).toEqual([]);
    });

    it('leaves findings unverified if the request times out', async () => {
        const provider = {
            chat: (_system, _messages, options) => new Promise<string>((_, reject) => {
                const signal = options!.signal!;
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
        } satisfies Pick<AIProvider, 'chat'>;
        const out = await verifyFindings(provider as AIProvider, [s('a')], () => ['line'], undefined, 10);
        expect(out[0].verification).toBe('unverified');
    });

    it('leaves findings unverified when evidence or a valid response is unavailable', async () => {
        expect(await verifyFindings(fake(new Error('down')), [s('a')], () => ['line'])).toMatchObject([{ verification: 'unverified' }]);
        expect(await verifyFindings(fake('invalid JSON'), [s('a')], () => ['line'])).toMatchObject([{ verification: 'unverified' }]);
        expect(await verifyFindings(fake('{"verdicts":[{"index":0,"verdict":"confirmed"}]}'), [s('a')], () => [])).toMatchObject([{ verification: 'unverified' }]);
    });

    it('finds the files a diff adds', () => {
        expect(newFilesIn('diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\ndiff --git a/y b/y\nindex 1..2\n')).toEqual(['x']);
    });
});
