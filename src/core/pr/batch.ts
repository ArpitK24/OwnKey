import { createHash } from 'crypto';
import type { Finding } from '../review/report.js';
import { receiptReason } from '../review/receipt.js';

// Only keep short descriptions of published findings. Never persist patches,
// prompts, suggested fixes or source snapshots in the cursor.
export interface Batch {
    key: string;
    head: string;
    base: string;
    retry: boolean;
    done: number;
    total: number;
    limit: number;
    confirmed: number;
    notes: string[];
    /** Deduplicate confirmations until this window commits, even if notes were clipped. */
    pending?: string[];
}

export interface Progress {
    reviewed: number;
    total: number;
    remaining: number;
    confirmed: number;
    files: string[];
    retry: boolean;
}

const MAX_HISTORY = 6000;
// Keep the base64-encoded checkpoint and rendered notes below GitHub's comment limit.
const MAX_PENDING = 800;

export function batchKey(inputs: unknown[]): string {
    return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
}

export function validBatch(b: Batch | undefined): b is Batch {
    return !!b && typeof b.retry === 'boolean' &&
        [b.head, b.base].every(sha => typeof sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) &&
        typeof b.key === 'string' && /^[0-9a-f]{64}$/.test(b.key) &&
        [b.done, b.total, b.limit, b.confirmed].every(n => Number.isSafeInteger(n) && n >= 0) &&
        b.limit > 0 && b.total > 0 && b.done <= b.total &&
        (b.pending === undefined || (b.retry && Array.isArray(b.pending) && b.pending.length <= MAX_PENDING && b.pending.length <= b.confirmed &&
            b.pending.every(id => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id)))) &&
        Array.isArray(b.notes) && b.notes.every(n => typeof n === 'string') &&
        b.notes.length <= b.confirmed && Buffer.byteLength(JSON.stringify(b.notes)) <= MAX_HISTORY;
}

export function advanceBatch(identity: Pick<Batch, 'key' | 'head' | 'base' | 'limit' | 'total'>, selected: number,
    previous: Batch | undefined, findings: Finding[], retry: boolean): Batch {
    const notes = [...(previous?.notes ?? [])];
    const pending = new Set(previous?.pending);
    let confirmed = previous?.confirmed ?? 0;
    for (const f of findings) {
        if (f.verification !== 'confirmed') continue;
        const id = batchKey([f.filePath, f.type, f.line, f.content]).slice(0, 24);
        if (pending.has(id)) continue;
        pending.add(id);
        confirmed++;
        const location = receiptReason(f.filePath) ?? 'File';
        const title = receiptReason(f.content)?.slice(0, 180) ?? 'Confirmed finding';
        const note = `${f.severity} · ${location}:${f.line} · ${title}`;
        if (Buffer.byteLength(JSON.stringify([...notes, note])) > MAX_HISTORY) continue;
        notes.push(note);
    }
    if (retry && pending.size > MAX_PENDING) throw new Error('Too many pending findings to save safely. Reduce --max-files.');
    return { ...identity, retry, done: (previous?.done ?? 0) + (retry ? 0 : selected),
        confirmed, notes, ...(retry ? { pending: [...pending] } : {}) };
}

export function progressFor(b: Batch, files: string[]): Progress {
    return { reviewed: b.done, total: b.total, remaining: b.total - b.done, confirmed: b.confirmed, files, retry: b.retry };
}

export function progressText(p: Progress): string {
    const status = `${p.reviewed} of ${p.total} eligible files reviewed · ${p.remaining} remaining · ${p.confirmed} confirmed findings so far.`;
    if (p.retry) return status + ' Verification incomplete. Use `@ownkey review` to retry this batch.';
    return status + (p.remaining ? ' Use `@ownkey review` for the next batch.' : ' Review complete.');
}

export function earlierFindings(batch: Batch): string {
    const lines = batch.notes.map(n => '- <code>' + n.replace(/[\r\n]/g, ' ').replace(/&/g, '&amp;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</code>');
    if (batch.confirmed > lines.length) lines.push(`${batch.confirmed - lines.length} more finding(s) omitted to fit the comment.`);
    return ['<details><summary>Earlier batches · ' + batch.confirmed + ' confirmed</summary>', '', ...lines, '', '</details>'].join('\n');
}
