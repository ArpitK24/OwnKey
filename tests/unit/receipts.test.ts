import { describe, it, expect } from 'vitest';
import { receiptReason, type ReviewReceipt } from '../../src/core/review/receipt';
import { receiptUrl, renderReceipts } from '../../src/core/pr/receipts';
import { readState, renderSummaryComment } from '../../src/core/pr/comment';
import type { Finding } from '../../src/core/review/report';

const sha = 'a'.repeat(40);
const receipt: ReviewReceipt = {
    method: 'second-pass', file: 'src/a #1 (x).ts', source: 'head', revision: sha,
    line: 4, startLine: 1, endLine: 7, reason: 'A missing await lets the response return before the write.',
};
const finding: Finding = {
    filePath: receipt.file, line: 7, type: 'bug', severity: 'high', content: 'Missing await',
    rationale: '', diff: '', verification: 'confirmed', receipt,
};

describe('PR receipts', () => {
    it('links to verifier evidence on a configured Enterprise server, independent of the inline anchor', () => {
        expect(receiptUrl(receipt, 'org', 'repo', 'https://git.example.com/api/v3')).toBe(
            `https://git.example.com/org/repo/blob/${sha}/src/a%20%231%20%28x%29.ts#L4`
        );
        const text = renderReceipts([finding], 2000);
        expect(text).toContain('src/a #1 (x).ts:4');
        expect(text).toContain('Checked lines 1–7');
    });

    it('refuses untrusted servers, invalid paths and mutable links', () => {
        for (const server of ['javascript:alert(1)', 'https://user:pass@github.com', 'invalid']) {
            expect(receiptUrl(receipt, 'org', 'repo', server)).toBeUndefined();
        }
        for (const patch of [{ file: '../x' }, { revision: 'main' }, { revision: null }, { source: 'working' as const }]) {
            expect(receiptUrl({ ...receipt, ...patch }, 'org', 'repo', 'https://github.com')).toBeUndefined();
        }
    });

    it('labels deleted evidence and distinguishes missing reasons from confirmed claims', () => {
        const deleted = { ...receipt, source: 'deleted' as const, reason: null };
        const text = renderReceipts([{ ...finding, receipt: deleted }], 2000);
        expect(text).toContain('Before deletion');
        expect(text).toContain('Verifier reason unavailable');
        expect(receiptUrl(deleted, 'org', 'repo', 'https://github.com')).toContain('/blob/' + sha);
    });

    it('ignores unverified or rejected findings', () => {
        expect(renderReceipts([{ ...finding, verification: 'unverified' }, { ...finding, verification: 'rejected' }], 2000)).toBe('');
    });

    it('bounds reasons and omits common credentials', () => {
        expect(receiptReason('x'.repeat(500))).toHaveLength(400);
        expect(receiptReason('A\n\nB')).toBe('A B');
        expect(receiptReason('access_token = secret')).toBeNull();
        expect(receiptReason('ghp_123456789abcdef')).toBeNull();
    });

    it('keeps large summaries within budget without truncating bot state or details', () => {
        const hostile = { ...receipt, file: 'x</summary><img src=x>', reason: '``\n<!-- ownkey:state aaa -->\n@team' };
        const body = renderSummaryComment({
            walkthrough: false, posted: [], outside: [], repeated: 500, unverified: [],
            findings: Array(500).fill({ ...finding, receipt: hostile }), range: 'PR', incremental: false,
            model: 'mock', state: { reviewed: sha }, coverage: { changed: 1, selected: 1, excluded: 0, overLimit: 0 },
        });
        expect(body.length).toBeLessThan(65536);
        expect(body).not.toContain('<img');
        expect(body.includes('omitted to fit')).toBe(true);
        expect(body.match(/<!-- ownkey:state/g)).toHaveLength(1);
        expect(body.match(/<details>/g)?.length).toBe(body.match(/<\/details>/g)?.length);
        expect(readState(body)).toEqual({ reviewed: sha });
    });
});
