/** Evidence from the verification pass, independent of a PR's posting location. */
export interface ReviewReceipt {
    method: 'second-pass';
    reason: string | null;
    file: string;
    line: number;
    startLine: number;
    endLine: number;
    source: 'head' | 'deleted' | 'staged' | 'working' | 'unknown';
    revision: string | null;
    url?: string;
}

export type ReceiptOrigin = Pick<ReviewReceipt, 'source' | 'revision'>;

/** The verifier returns untrusted text. Omit likely secrets rather than echo them. */
export function receiptReason(raw: string): string | null {
    const text = raw.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]+/g, ' ').trim();
    if (!text) return null;
    if (/(?:bearer\s+\S+|-----BEGIN .*PRIVATE KEY|(?:api[_-]?key|password|secret|token)["']?\s*[:=]|(?:gh[pousr]_|github_pat_|sk-|AIza|AKIA|xox[baprs]-)[\w-]{8,}|[a-z]+:\/\/[^/\s]+:[^/\s]+@)/i.test(text)) {
        return null;
    }
    return text.length > 400 ? text.slice(0, 399) + '…' : text;
}
