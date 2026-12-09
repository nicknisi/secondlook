import { counts } from './score.js';
import type { Finding, Impact, Result } from './types.js';

const RANK = { P0: 0, P1: 1, P2: 2 } as const;

const ordered = (findings: readonly Finding[]): Finding[] =>
  [...findings].sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.path.localeCompare(b.path) || a.line - b.line);

const capital = (text: string): string => text.replace(/^./, (first) => first.toUpperCase());

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;

const NOTES = 'on syntax and style, not counted in the score';

// A full commit hash is cut for the terminal. The comment keeps it whole, for tools that match on it.
/** A full commit id cut to 12 characters. What follows it, such as `-dirty`, stays. */
const short = (head: string): string => head.replace(/^([0-9a-f]{12})[0-9a-f]{28}(?![0-9a-f])/i, '$1');

// Finding text is written by a model that read the code under review, so it is untrusted: keep it to one line with no control characters.
const oneLine = (text: string): string =>
  text
    .replace(/\s+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim();

// For a Markdown table cell: no HTML, no table breaks, no hidden link targets, no @mentions or #references.
// shortcut: bare URLs still become links, defang them if a comment is ever seen carrying one that matters.
const cell = (text: string): string =>
  oneLine(text)
    .replace(/[\\`*_[\]<>|~]/g, '\\$&')
    .replace(/[@#]/g, '$&\u200b');

/** `4/5  high`, the diff signals, and every rubric verdict when the model pass ran. */
const stake = (impact: Impact): string[] => {
  const head = `${impact.level}/5  ${impact.band}${impact.error === undefined ? '' : `  (from the diff alone: the model pass failed, ${oneLine(impact.error)})`}`;
  if (impact.rubric && impact.rubric.length > 0) {
    const signals = impact.reasons
      .filter((reason) => reason.from === 'signals')
      .map((reason) => `${oneLine(reason.signal)}: ${oneLine(reason.detail)}`);
    const verdicts = impact.rubric.map((entry) => {
      const detail = oneLine(entry.why);
      const name = oneLine(entry.category).padEnd(12);
      const label = oneLine(entry.label);
      return detail ? `${name}  ${label.padEnd(6)}  ${detail}` : `${name}  ${label}`;
    });
    return [head, ...signals, ...verdicts];
  }
  return [head, ...impact.reasons.map((reason) => `${oneLine(reason.signal)}: ${oneLine(reason.detail)}`)];
};

/** Why the score is what it is. Follows score(): an incomplete review with nothing blocking is capped at 3. */
function reason(result: Result): string {
  const { coverage } = result;
  const findings = result.findings.filter(counts);
  const blocking = findings.filter((finding) => finding.priority !== 'P2').length;
  const incomplete = coverage.failed.length > 0 || coverage.reviewed + coverage.cached < coverage.files;
  if (blocking > 0)
    return `${plural(blocking, 'blocking finding')}${incomplete ? ', and the review is incomplete' : ''}`;
  if (incomplete) return 'capped at 3: the review is incomplete';
  return findings.length >= 2 ? `nothing blocking, ${findings.length} smaller findings` : 'nothing blocking';
}

function covered(result: Result): string {
  const { files, reviewed, cached } = result.coverage;
  if (files === 0) return 'no files to review: every changed file is ignored';
  return `${reviewed + cached} of ${plural(files, 'file')} reviewed${cached > 0 ? ` (${cached} carried over unchanged)` : ''}`;
}

/** A Result as plain text, for a terminal. */
export function toText(result: Result): string {
  const lines = [`Confidence  ${result.score}/5  ${reason(result)}`];
  if (result.impact) {
    const [top = '', ...reasons] = stake(result.impact);
    lines.push(`Impact      ${top}`, ...reasons.map((line) => `            ${line}`));
  }
  lines.push(
    `${short(result.head)}  ${result.origin === undefined ? covered(result) : `from ${oneLine(result.origin)}, not from a review by secondlook`}`,
    '',
  );
  const notes = result.findings.filter((finding) => !counts(finding));
  for (const finding of ordered(result.findings.filter(counts))) {
    lines.push(
      `  ${finding.priority}  ${oneLine(finding.path)}:${finding.line}${finding.was ? `  was ${finding.was}` : ''}`,
      `      ${oneLine(finding.title)}`,
      `      ${oneLine(finding.why)}`,
    );
    if (finding.check) lines.push(`      second look: ${oneLine(finding.check)}`);
  }
  if (notes.length === result.findings.length) lines.push('  no findings');
  if (notes.length > 0) lines.push('', `  ${plural(notes.length, 'note')} ${NOTES}`);
  for (const note of ordered(notes)) {
    lines.push(
      `  ${oneLine(note.type ?? '')}  ${oneLine(note.path)}:${note.line}  ${oneLine(note.title)}`,
      `      ${oneLine(note.why)}`,
    );
  }
  lines.push('');
  for (const failed of result.coverage.failed) {
    lines.push(`session "${oneLine(failed.lens)}" failed: ${oneLine(failed.error)}`);
  }
  for (const { finding, reason: why } of result.dropped) {
    lines.push(`set aside: ${oneLine(finding.path)}:${finding.line} ${oneLine(finding.title)} (${oneLine(why)})`);
  }
  if (result.sources.length > 0) lines.push(`rules from: ${result.sources.map(oneLine).join(', ')}`);
  const { ms, runs, usd } = result.usage;
  if (result.origin === undefined) {
    lines.push(`${plural(runs, 'session')}  ${Math.round(ms / 1000)}s${usd > 0 ? `  $${usd.toFixed(2)}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * A Result as a pull request comment. The first line is `Confidence Score: N/5` and the second names the commit,
 * the two things tools that read Greptile's summary comment look for. Both come before any model-written text,
 * so a finding can't pose as either.
 */
export function toComment(result: Result): string {
  const parts = [
    `## Confidence Score: ${result.score}/5\n<sub>Last reviewed commit: ${result.head}</sub>`,
    `${capital(reason(result))}. ${result.origin === undefined ? capital(covered(result)) : `Scored from ${cell(result.origin)}, not from a review by secondlook`}.`,
  ];
  if (result.impact) {
    const { impact } = result;
    const failed =
      impact.error === undefined ? '' : ` From the diff alone: the model pass failed (${cell(impact.error)}).`;
    const items =
      impact.rubric && impact.rubric.length > 0
        ? [
            ...impact.reasons
              .filter((each) => each.from === 'signals')
              .map((each) => `- ${cell(each.signal)}: ${cell(each.detail)}`),
            ...impact.rubric.map((entry) => {
              const label = entry.verdict > 1 ? `**${cell(entry.label)}**` : cell(entry.label);
              const detail = cell(entry.why);
              return `- ${cell(entry.category)} (${label})${detail ? `: ${detail}` : ''}`;
            }),
          ]
        : impact.reasons.map((each) => `- ${cell(each.signal)}: ${cell(each.detail)}`);
    // What is at stake if the change is wrong. It is separate from the score and never changes it.
    parts.push([`**Impact: ${impact.level}/5 (${impact.band}).**${failed}`, ...items].join('\n'));
  }
  const counted = result.findings.filter(counts);
  const notes = result.findings.filter((finding) => !counts(finding));
  if (counted.length === 0) parts.push('No findings.');
  else {
    const rows = ordered(counted).map((finding) => {
      const priority = finding.priority === 'P2' ? 'P2' : `**${finding.priority}**`;
      const was = finding.was ? ` (was ${finding.was})` : '';
      const check = finding.check ? `<br>Second look: ${cell(finding.check)}` : '';
      return `| ${priority} | ${cell(finding.path)}:${finding.line} | **${cell(finding.title)}**${was}<br>${cell(finding.why)}${check} |`;
    });
    parts.push(['| | Where | Finding |', '| --- | --- | --- |', ...rows].join('\n'));
  }
  if (notes.length > 0) {
    const items = ordered(notes).map(
      (note) =>
        `- ${cell(note.type ?? '')}: ${cell(note.path)}:${note.line} **${cell(note.title)}**<br>${cell(note.why)}`,
    );
    parts.push(
      `<details><summary>${plural(notes.length, 'note')} ${NOTES}</summary>\n\n${items.join('\n')}\n\n</details>`,
    );
  }
  if (result.coverage.failed.length > 0) {
    parts.push(
      result.coverage.failed.map((failed) => `Session "${cell(failed.lens)}" failed: ${cell(failed.error)}`).join('\n'),
    );
  }
  if (result.dropped.length > 0) {
    const items = result.dropped.map(
      ({ finding, reason: why }) => `- ${cell(finding.path)}:${finding.line} ${cell(finding.title)}: ${cell(why)}`,
    );
    parts.push(
      `<details><summary>${plural(result.dropped.length, 'finding')} set aside</summary>\n\n${items.join('\n')}\n\n</details>`,
    );
  }
  if (result.sources.length > 0) parts.push(`<sub>Rules from: ${result.sources.map(cell).join(', ')}</sub>`);
  return parts.join('\n\n');
}
