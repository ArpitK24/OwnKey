import { earlierFindings, progressText, validBatch, type Batch, type Progress } from './batch.js';
import type { ReviewCoverage } from '../review/run.js';
import { coverageMessage, type Finding } from '../review/report.js';
import { renderReceipts } from './receipts.js';
import type { PullSummary } from './summary.js';

/** Older clients replace any legacy summary they recognize, dropping unknown state. */
export const LEGACY_MARKER = '<!-- ownkey-review -->';
export const SUMMARY_MARKER = '<!-- ownkey-review-v2 -->';

export interface CommandId {
    source: 'issue' | 'review';
    id: number;
}

const COMMAND_LIMIT = 128;

function validIds(ids: unknown): ids is number[] {
    return Array.isArray(ids) && ids.length <= COMMAND_LIMIT &&
        ids.every((id, i) => Number.isSafeInteger(id) && id > 0 && (!i || id > ids[i - 1]));
}

/** What the bot remembers between runs, kept in a hidden line of its summary comment. */
export interface BotState {
    /** Head commit of the last completed review */
    reviewed?: string;
    /** Set with "@ownkey pause", cleared with "@ownkey resume" */
    paused?: boolean;
    batch?: Batch;
    commands?: Record<CommandId['source'], number[]>;
}

// Keep the two GitHub ID spaces separate. Allow out-of-order delivery within the
// retained range and reject stale IDs below it instead of reapplying an old command.
export function commandSeen(state: BotState, command: CommandId): boolean {
    const ids = state.commands?.[command.source] ?? [];
    return ids.includes(command.id) || (ids.length === COMMAND_LIMIT && command.id < ids[0]);
}

export function recordCommand(state: BotState, command: CommandId): BotState {
    const commands = state.commands ?? { issue: [], review: [] };
    const ids = [...commands[command.source], command.id].sort((a, b) => a - b).slice(-COMMAND_LIMIT);
    return { ...state, commands: { ...commands, [command.source]: ids } };
}

export const STATE_RE = /<!-- ownkey:state ([A-Za-z0-9+/=]+) -->\s*$/;

export function readState(body: string | undefined): BotState {
    const m = STATE_RE.exec(body ?? '');
    if (!m) return {};
    try {
        const s = JSON.parse(Buffer.from(m[1], 'base64').toString('utf-8'));
        if (!s || typeof s !== 'object') return {};
        return {
            ...(typeof s.reviewed === 'string' && /^[0-9a-f]{3,64}$/.test(s.reviewed) ? { reviewed: s.reviewed } : {}),
            ...(s.paused === true ? { paused: true } : {}),
            ...(validIds(s.commands?.issue) && validIds(s.commands?.review)
                ? { commands: { issue: s.commands.issue, review: s.commands.review } } : {}),
            ...(validBatch(s.batch) ? { batch: s.batch } : {}),
        };
    } catch {
        return {};
    }
}

export function writeState(state: BotState): string {
    return `<!-- ownkey:state ${Buffer.from(JSON.stringify(state), 'utf-8').toString('base64')} -->`;
}

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;

function counts(findings: Finding[]): string {
    return SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length] as const)
        .filter(([, n]) => n)
        .map(([s, n]) => `${n} ${s}`)
        .join(', ');
}

function plural(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function cell(s: string): string {
    return s.replace(/\|/g, '\\|').replace(/\n+/g, ' ');
}

export interface SummaryCommentInput {
    summary?: PullSummary;
    walkthrough: boolean;
    /** Findings posted inline on this run */
    posted: Finding[];
    /** Include repeated confirmations without duplicating their inline comments. */
    findings?: Finding[];
    /** Findings this run that could not go inline (outside the diff) */
    outside: Finding[];
    unverified: Finding[];
    /** Findings skipped because an earlier comment already covers them */
    repeated: number;
    /** e.g. "abc1234..def5678" or "the whole pull request" */
    range: string;
    incremental: boolean;
    model: string;
    state: BotState;
    gateMessage?: string;
    marker?: string;
    coverage: ReviewCoverage;
    paused?: boolean;
    note?: string;
    progress?: Progress;
    previous?: Batch;
}

/** The single summary comment the bot keeps up to date on a pull request. */
export function renderSummaryComment(input: SummaryCommentInput): string {
    const out: string[] = [input.marker ?? SUMMARY_MARKER, input.marker ? '## OwnKey required check' : '## OwnKey review', ''];
    if (input.gateMessage) out.push(input.gateMessage, '');
    if (input.paused) {
        out.push('Automatic reviews are paused on this pull request. Comment `@ownkey resume` to turn them back on, or `@ownkey review` for a one-off review.', '');
    }
    if (input.progress) out.push('### Review progress', '', progressText(input.progress), '');
    if (input.previous?.confirmed) out.push(earlierFindings(input.previous), '');
    const s = input.summary;
    if (s) {
        out.push(input.progress && !input.note ? '### Batch summary' : '### Summary', '', s.summary, '');
        if (input.walkthrough && s.changes.length) {
            out.push('### Walkthrough', '', '| Files | Change |', '|---|---|');
            for (const g of s.changes) out.push(`| ${g.files.map((f) => `\`${f}\``).join('<br>')} | ${cell(g.summary)} |`);
            out.push('');
            if (s.diagram) out.push('<details><summary>Sequence diagram</summary>', '', '```mermaid', s.diagram, '```', '', '</details>', '');
        }
        out.push(`**Estimated review effort:** ${s.effort}/5${s.minutes ? ` (about ${s.minutes} min)` : ''}`, '');
        if (s.attention.length) {
            out.push('### Worth a close look', '');
            for (const a of s.attention) out.push(`- ${a}`);
            out.push('');
        }
    }

    out.push(input.progress ? '### Current batch findings' : '### Findings', '');
    const scope = input.incremental ? `the changes in ${input.range}` : input.range;
    if (input.note) out.push(input.note, '');
    else if (input.coverage.changed && !input.coverage.selected) out.push('No changed files were selected for review.', '');
    else if (!input.posted.length && !input.outside.length) {
        const result = input.gateMessage ? 'No new findings at the reporting severity' : input.unverified.length || input.coverage.selected < input.coverage.changed ? 'No new confirmed findings in selected files' : 'No new issues';
        out.push(`${result} in ${scope}.${input.repeated ? ` ${plural(input.repeated, 'earlier finding')} still ${input.repeated === 1 ? 'stands' : 'stand'} in ${input.repeated === 1 ? 'its thread' : 'their threads'}.` : ''}`, '');
    } else {
        const all = [...input.posted, ...input.outside];
        out.push(
            `${plural(all.length, 'new finding')} in ${scope}: ${counts(all)}.` +
                (input.posted.length ? ` ${input.posted.length === all.length ? (all.length === 1 ? 'It is' : 'All are') : `${input.posted.length} are`} inline on the diff.` : '') +
                (input.repeated ? ` ${plural(input.repeated, 'finding')} raised earlier ${input.repeated === 1 ? 'was' : 'were'} not repeated.` : ''),
            ''
        );
        if (input.outside.length) {
            out.push('<details><summary>Findings outside the diff</summary>', '', '| Severity | Location | Finding |', '|---|---|---|');
            for (const f of input.outside) out.push(`| ${f.severity} | \`${f.filePath}:${f.line}\` | ${cell(f.content)} |`);
            out.push('', '</details>', '');
        }
    }
    if (input.unverified.length) {
        out.push('#### Unverified findings', '', 'Only confirmed findings can trigger the severity gate.', '', '| Severity | Location | Finding |', '|---|---|---|');
        for (const f of input.unverified) out.push(`| ${f.severity} | \`${f.filePath}:${f.line}\` | ${cell(f.content)} |`);
        out.push('');
    }
    const receiptIndex = out.length;
    if (input.progress) {
        if (!input.note) out.push(`This batch selected ${input.coverage.selected} files (${input.coverage.excluded} excluded, ${input.coverage.overLimit} over the file limit).`, '');
    } else out.push(coverageMessage(input.coverage), '');

    out.push(
        `<sub>Review scope ${input.range} with \`${input.model}\`${input.incremental ? ' (incremental)' : ''}. ` +
            'Reply with `@ownkey <question>` to ask about the code, or `@ownkey help` for commands. ' +
            'Configure with <code>.ownkey.yml</code>. Powered by <a href="https://github.com/ArpitK24/OwnKey">OwnKey</a> on your own model key.</sub>'
    );
    out.push(writeState(input.state));
    // Reserve room for existing findings, coverage and checkpoint before adding receipts.
    const budget = 65000 - out.join('\n').length - 2;
    const receipts = renderReceipts(input.findings ?? [...input.posted, ...input.outside], budget);
    if (receipts) out.splice(receiptIndex, 0, receipts);
    const body = out.join('\n') + '\n';
    if (body.length <= 65000) return body;
    const footer = '\n\nComment shortened to fit GitHub. See inline threads and review outputs.\n' + writeState(input.state) + '\n';
    return body.slice(0, 65000 - footer.length) + footer;
}

export const HELP_TEXT = `**OwnKey commands** (comment on the pull request):

| Command | What it does |
|---|---|
| \`@ownkey review\` | Continue the next batch or review changes since the last review |
| \`@ownkey full review\` | Review the whole pull request again from scratch |
| \`@ownkey summary\` | Regenerate the summary and walkthrough |
| \`@ownkey pause\` | Stop automatic reviews on this pull request |
| \`@ownkey resume\` | Turn automatic reviews back on |
| \`@ownkey help\` | Show this list |
| \`@ownkey <anything else>\` | Ask a question; OwnKey reads the code before it answers. In a review thread, it answers about that line. |

To teach OwnKey something for every future review, add it under \`learnings:\` in \`.ownkey.yml\`.`;
