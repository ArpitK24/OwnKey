import { receiptReason, type ReceiptOrigin, type ReviewReceipt } from './receipt.js';
import { AIProvider } from '../../ai/provider.js';
import type { Suggestion } from '../../types/index.js';

export const VERIFY_SYSTEM_PROMPT = `You are a strict senior engineer double-checking another reviewer's findings before they are posted.
For each finding you get the claim and the exact current code around the line it points at, with line numbers.
Reject a finding when the code shown does not have the problem: the claimed syntax error is not there, the "duplicate"
is just the file being added, the issue is already handled in the code shown, or the claim is speculation about code
you cannot see. Confirm it only when the code shown supports it. When unsure, reject.

Reply with exactly one JSON object:
{"verdicts": [{"index": 0, "verdict": "confirmed" | "rejected", "reason": "one short sentence"}]}`;

export type VerificationStatus = 'confirmed' | 'rejected' | 'unverified';
export type ReviewedSuggestion = Suggestion & { verification: VerificationStatus; receipt?: ReviewReceipt };

export interface Verdict {
    index: number;
    status: 'confirmed' | 'rejected';
    reason: string;
}

const CONTEXT_LINES = 12;
const MAX_FINDINGS_PER_CALL = 20;
const VERIFICATION_TIMEOUT_MS = 60_000;

function evidenceRange(lines: string[], line: number | undefined, context = CONTEXT_LINES) {
    const count = Math.max(1, lines.length - Number(lines[lines.length - 1] === ''));
    const at = Math.min(Math.max(1, line ?? 1), count);
    return { line: at, startLine: Math.max(1, at - context), endLine: Math.min(count, at + context) };
}

/** Numbered lines around a finding, the evidence the checker sees. */
export function evidence(lines: string[] | undefined, line: number | undefined, context = CONTEXT_LINES): string {
    if (!lines || !lines.length) return '(file not available)';
    const { line: at, startLine: from, endLine: to } = evidenceRange(lines, line, context);
    const out: string[] = [];
    for (let n = from; n <= to; n++) out.push(`${String(n).padStart(5)}${n === at ? ' >' : '  '} ${lines[n - 1]}`);
    return out.join('\n');
}

export function parseVerdicts(reply: string, count: number): Verdict[] | undefined {
    const parsed = AIProvider.extractJson(reply);
    const list: any[] | undefined = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.verdicts) ? parsed.verdicts : undefined;
    if (!list) return undefined;
    const verdicts = new Map<number, Verdict>();
    const disputed = new Set<number>();
    for (const v of list) {
        const index = v?.index;
        if (!Number.isInteger(index) || index < 0 || index >= count || disputed.has(index)) continue;
        const status = typeof v.verdict === 'string' ? v.verdict.trim().toLowerCase() : undefined;
        if (status !== 'confirmed' && status !== 'rejected') continue;
        const previous = verdicts.get(index);
        if (previous && previous.status !== status) {
            verdicts.delete(index);
            disputed.add(index);
            continue;
        }
        verdicts.set(index, { index, status, reason: typeof v.reason === 'string' ? v.reason.trim() : '' });
    }
    return [...verdicts.values()];
}

/**
 * Check findings against nearby code. Missing evidence, missing verdicts, and
 * failed requests leave findings unverified.
 */
export async function verifyFindings(
    provider: AIProvider,
    findings: Suggestion[],
    readLines: (file: string) => string[] | undefined,
    onRejected?: (finding: Suggestion, reason: string) => void,
    timeoutMs = VERIFICATION_TIMEOUT_MS,
    origin?: (file: string, lines: string[]) => ReceiptOrigin
): Promise<ReviewedSuggestion[]> {
    const reviewed = findings.map((finding): ReviewedSuggestion => ({ ...finding, verification: 'unverified' }));
    for (let start = 0; start < findings.length; start += MAX_FINDINGS_PER_CALL) {
        const batch = reviewed.slice(start, start + MAX_FINDINGS_PER_CALL);
        const evidenceByIndex = batch.map((finding) => readLines(finding.filePath));
        const body = batch
            .flatMap((f, i) => {
                if (!evidenceByIndex[i]?.length) return [];
                return [
                    `## Finding ${i}`,
                    `File: ${f.filePath}, line ${f.line ?? '?'} (${f.severity} ${f.type})`,
                    `Claim: ${f.content}`,
                    f.rationale ? `Reasoning: ${f.rationale}` : '',
                    'Current code:',
                    '```',
                    evidence(evidenceByIndex[i], f.line),
                    '```',
                ]
                    .filter(Boolean)
                    .join('\n');
            })
            .join('\n\n');
        if (!body) continue;
        let verdicts: Verdict[] | undefined;
        try {
            const reply = await provider.chat(
                VERIFY_SYSTEM_PROMPT,
                [{ role: 'user', content: `${body}\n\nReply with the JSON object only.` }],
                { signal: AbortSignal.timeout(timeoutMs) }
            );
            verdicts = parseVerdicts(reply, batch.length);
        } catch {
            verdicts = undefined;
        }
        for (const v of verdicts ?? []) {
            if (!evidenceByIndex[v.index]?.length) continue;
            const finding = batch[v.index];
            finding.verification = v.status;
            if (v.status === 'confirmed') {
                const lines = evidenceByIndex[v.index]!;
                finding.receipt = {
                    method: 'second-pass',
                    reason: receiptReason(v.reason),
                    file: finding.filePath,
                    ...evidenceRange(lines, finding.line),
                    ...(origin?.(finding.filePath, lines) ?? { source: 'unknown', revision: null }),
                };
            }
            if (v.status === 'rejected') onRejected?.(batch[v.index], v.reason);
        }
    }
    return reviewed;
}
