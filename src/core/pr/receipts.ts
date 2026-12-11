import { receiptReason, type ReviewReceipt } from '../review/receipt.js';
import type { Finding } from '../review/report.js';

function segment(value: string): string {
    return encodeURIComponent(value).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
}

/** Build links only from the client repository and locally verified revision. */
export function receiptUrl(receipt: ReviewReceipt, owner: string, repo: string, server: string): string | undefined {
    const { revision, file, line, source } = receipt;
    if (!revision || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision) || (source !== 'head' && source !== 'deleted')) return;
    const parts = file.split('/');
    if ([owner, repo, ...parts].some(p => !p || p === '.' || p === '..')) return;
    try {
        const base = new URL(server);
        if (base.protocol !== 'https:' || base.username || base.password) return;
        return `${base.origin}/${segment(owner)}/${segment(repo)}/blob/${revision}/${parts.map(segment).join('/')}#L${line}`;
    } catch {
        return undefined;
    }
}

// Escape untrusted values even inside HTML to prevent hidden bot-state markers.
function escapeHtml(text: string): string {
    return text.replace(/[\r\n]/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function literal(text: string): string {
    const fence = '`'.repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length)));
    return fence + ' ' + text.replace(/[\r\n]/g, ' ').replace(/<!--/g, '‹!--') + ' ' + fence;
}

function block(finding: Finding, receipt: ReviewReceipt): string {
    const { file, line, startLine, endLine, source, revision, url, reason } = receipt;
    const label = source === 'deleted' ? 'Before deletion' : source === 'head' ? 'Reviewed commit'
        : source === 'staged' ? 'Staged snapshot' : source === 'working' ? 'Working tree' : 'Local snapshot';
    const location = escapeHtml(`${file}:${line}`);
    const title = receiptReason(String(finding.content))?.slice(0, 140) ?? 'Confirmed finding';
    const reference = revision ? ` · ${url ? `[${revision.slice(0, 8)}](${url})` : revision.slice(0, 8)}` : '';
    return [
        `<details><summary>Why OwnKey confirmed this · <code>${location}</code></summary>`, '',
        `**${finding.severity}** · ${literal(title)}`, '',
        reason ? literal(reason) : 'Verifier reason unavailable.', '',
        `${label}${reference} · Checked lines ${startLine}–${endLine}`, '',
        '</details>', '',
    ].join('\n');
}

export function renderReceipts(findings: Finding[], budget: number): string {
    const confirmed = findings.filter(f => f.verification === 'confirmed' && f.receipt);
    if (!confirmed.length) return '';
    let output = '### Review receipts\n\n';
    for (const [i, finding] of confirmed.entries()) {
        const next = block(finding, finding.receipt!) + '\n';
        if (output.length + next.length + (i + 1 < confirmed.length ? 100 : 0) > budget) {
            const note = `${confirmed.length - i} more receipt(s) omitted to fit the summary. Use JSON output for the full list.\n\n`;
            return output.length + note.length <= budget ? output + note : i ? output : '';
        }
        output += next;
    }
    return output;
}
