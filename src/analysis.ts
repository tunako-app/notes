// What can be read from the text of a page without a database: its links, cards, mentions, task lines, the
// actions to propose, a plain excerpt, and a line diff. Pure functions, so they are tested alone.
import { createHash } from 'node:crypto';

export const URN_SRC = 'urn:tunako:[a-z0-9-]+:[a-z]+:[a-z]+:[A-Za-z0-9_-]+';
const URN_G = new RegExp(URN_SRC, 'g');

export type RefKind = 'link' | 'card' | 'task' | 'attachment' | 'mention';
export interface Ref {
  urn: string;
  kind: RefKind;
}

/** The text with fenced and inline code blanked: an example of syntax in a code block cites nothing. */
export function withoutCode(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length));
}

export function mentionsIn(md: string): string[] {
  const ids = [...withoutCode(md).matchAll(/<@([A-Za-z0-9_.-]+)>/g)].map((m) => m[1]);
  return [...new Set(ids)];
}

/** Every object the page cites, once per (urn, kind). A mention becomes the URN of the ID user. */
export function refsIn(md: string, org: string): Ref[] {
  const text = withoutCode(md);
  const out = new Map<string, Ref>();
  const add = (urn: string, kind: RefKind) => out.set(`${kind} ${urn}`, { urn, kind });
  for (const line of text.split('\n')) {
    const bare = new RegExp(`^\\s*<?(${URN_SRC})>?\\s*$`).exec(line);
    if (bare) {
      add(bare[1], 'card');
      continue;
    }
    const isCheckbox = /^\s*[-*+] \[[ xX]\]/.test(line);
    for (const m of line.matchAll(new RegExp(`(!?)\\[[^\\]]*\\]\\((${URN_SRC})\\)`, 'g'))) {
      add(m[2], m[1] ? 'attachment' : 'link');
    }
    // A URN left on a checkbox line, outside any link, is the task the line stands for.
    if (isCheckbox) {
      const stripped = line.replace(new RegExp(`!?\\[[^\\]]*\\]\\(${URN_SRC}\\)`, 'g'), '');
      for (const m of stripped.matchAll(URN_G)) add(m[0], 'task');
    }
  }
  for (const id of mentionsIn(md)) add(`urn:tunako:${org}:id:user:${id}`, 'mention');
  return [...out.values()];
}

/** The page URNs a text links to (the backlink edges). */
export const pageLinksIn = (md: string, org: string) =>
  refsIn(md, org)
    .filter((r) => r.kind === 'link' && r.urn.split(':')[3] === 'notes' && r.urn.split(':')[4] === 'page')
    .map((r) => r.urn);

/** The same text with each page link rewritten by `map` (the export turns them into relative paths). */
export function mapPageLinks(md: string, map: (urn: string, label: string) => string | null): string {
  return md.replace(
    new RegExp(`\\[([^\\]]*)\\]\\((${URN_SRC})\\)`, 'g'),
    (whole, label: string, urn: string) => {
      const parts = urn.split(':');
      if (parts[3] !== 'notes' || parts[4] !== 'page') return whole;
      const target = map(urn, label);
      return target === null ? label : `[${label}](${target})`;
    },
  );
}

/** Text without Markdown marks, for excerpts and for finding a comment's anchor again. */
export function plainText(md: string): string {
  return withoutCode(md)
    .replace(/<@([A-Za-z0-9_.-]+)>/g, '@$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(new RegExp(URN_SRC, 'g'), '')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+] \[[ xX]\]|[-*+]|\d+\.)\s*/gm, '')
    .replace(/\[!(INFO|WARNING|NOTE)\]/g, '')
    .replace(/[*_~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The first sentence-ish run of text, 200 characters at most: the card preview and the tree excerpt. */
export function excerptOf(md: string, max = 200): string {
  const text = plainText(md);
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

// ---- actions ----

export interface Detected {
  id: string;
  text: string;
  line: number;
  assigneeName?: string;
  dueOn?: string;
  /** Set when the line already carries a task URN: the action was sent. */
  taskUrn?: string;
}

const MONTHS = [
  'janvier',
  'février',
  'mars',
  'avril',
  'mai',
  'juin',
  'juillet',
  'août',
  'septembre',
  'octobre',
  'novembre',
  'décembre',
];
const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

/** A person's full name or first name as a word of a line ("Karim Haddad doit", "Karim doit"). */
function nameRe(name: string, after: string): RegExp {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const first = name.trim().split(/\s+/)[0];
  const alt = [name.trim(), first].filter(Boolean).map(esc).join('|');
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt || '(?!)'})${after}`, 'iu');
}

/** "jeudi 17 décembre", "17/12/2026", "2026-12-17" read from a line. `ref` decides the year when it is missing. */
export function dateIn(line: string, ref: Date): string | undefined {
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(line);
  if (iso) return iso[0];
  const fr = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(line);
  if (fr) return `${fr[3]}-${fr[2].padStart(2, '0')}-${fr[1].padStart(2, '0')}`;
  const named = new RegExp(`\\b(\\d{1,2})(?:er)? (${MONTHS.map(fold).join('|')})(?: (\\d{4}))?\\b`).exec(
    fold(line),
  );
  if (!named) return undefined;
  const month = MONTHS.map(fold).indexOf(named[2]);
  let year = named[3] ? Number(named[3]) : ref.getUTCFullYear();
  // Without a year, a date well before the reference is the next year's.
  if (!named[3] && Date.UTC(year, month, Number(named[1])) < ref.getTime() - 30 * 86_400_000) year += 1;
  return `${year}-${String(month + 1).padStart(2, '0')}-${named[1].padStart(2, '0')}`;
}

const actionId = (text: string) =>
  createHash('sha1').update(fold(text).replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);

/**
 * The actions of a note, found without any AI: a `/task` line, a task-list item still to do, a line under a
 * heading "Actions" or "À faire", a sentence "X doit ..." where X is an invitee. A line that already carries a
 * task URN is an action that was sent.
 */
export function detectActions(md: string, names: string[], ref: Date): Detected[] {
  const out: Detected[] = [];
  const seen = new Set<string>();
  let underActions = false;
  const lines = withoutCode(md).split('\n');
  lines.forEach((raw, i) => {
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(raw);
    if (heading) {
      underActions = /^(actions?|a faire)\b/.test(fold(heading[1]).trim());
      return;
    }
    const urn = /urn:tunako:[a-z0-9-]+:tasks:task:[A-Za-z0-9_-]+/.exec(raw)?.[0];
    const clean = raw
      .replace(new RegExp(URN_SRC, 'g'), '')
      .replace(/^\s*(?:[-*+]|\d+\.)\s*(?:\[[ xX]\]\s*)?/, '')
      .replace(/^\s*\/task\s+/i, '')
      .replace(/<@[A-Za-z0-9_.-]+>/g, '')
      .trim();
    if (!clean) return;
    const slash = /^\s*\/task\s+\S/i.test(raw);
    const todoBox = /^\s*[-*+] \[ \]\s+\S/.test(raw);
    const listUnderActions = underActions && /^\s*(?:[-*+]|\d+\.)\s+\S/.test(raw);
    const named = names.find((n) => nameRe(n, '\\s+doit\\b').test(raw));
    const sent = Boolean(urn);
    if (!(slash || todoBox || listUnderActions || named || (sent && /^\s*[-*+] \[[ xX]\]/.test(raw)))) return;
    const id = actionId(clean);
    if (seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      text: clean,
      line: i + 1,
      assigneeName: names.find((n) => nameRe(n, '').test(raw)),
      dueOn: dateIn(raw, ref),
      ...(urn ? { taskUrn: urn } : {}),
    });
  });
  return out;
}

/** Adds the task URN to the line an action was found on: the line becomes the two-way checkbox of the task. */
export function stampTaskUrn(md: string, line: number, urn: string): string {
  const lines = md.split('\n');
  const raw = lines[line - 1] ?? '';
  if (raw.includes(urn)) return md;
  if (/^\s*[-*+] \[[ xX]\]/.test(raw)) lines[line - 1] = `${raw.trimEnd()} ${urn}`;
  else {
    const indent = /^\s*/.exec(raw)?.[0] ?? '';
    const body = raw
      .trim()
      .replace(/^\/task\s+/i, '')
      .replace(/^(?:[-*+]|\d+\.)\s+/, '');
    lines[line - 1] = `${indent}- [ ] ${body} ${urn}`;
  }
  return lines.join('\n');
}

/** Ticks or unticks every checkbox line that carries this task URN. Returns the new text and whether it changed. */
export function setTaskChecked(
  md: string,
  taskUrn: string,
  done: boolean,
): { markdown: string; changed: boolean } {
  let changed = false;
  const lines = md.split('\n').map((l) => {
    if (!l.includes(taskUrn)) return l;
    const next = l.replace(/^(\s*[-*+] )\[[ xX]\]/, `$1[${done ? 'x' : ' '}]`);
    if (next !== l) changed = true;
    return next;
  });
  return { markdown: lines.join('\n'), changed };
}

/** Which task URNs are ticked in this text (a checkbox line that carries one). */
export function taskStates(md: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const line of withoutCode(md).split('\n')) {
    const box = /^\s*[-*+] \[([ xX])\]/.exec(line);
    const urn = /urn:tunako:[a-z0-9-]+:tasks:task:[A-Za-z0-9_-]+/.exec(line)?.[0];
    if (box && urn) out.set(urn, box[1] !== ' ');
  }
  return out;
}

// ---- diff ----

export interface Hunk {
  op: 'equal' | 'add' | 'remove';
  text: string;
  fromLine?: number;
  toLine?: number;
}

/** Line diff by longest common subsequence: enough for a page (a few thousand lines at most). */
export function lineDiff(a: string, b: string): Hunk[] {
  const x = a.split('\n');
  const y = b.split('\n');
  const n = x.length;
  const m = y.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: Hunk[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) out.push({ op: 'equal', text: x[i], fromLine: ++i, toLine: ++j });
    // Within a changed block the removed lines come before the added ones, as in any diff.
    else if (i < n && (j === m || lcs[i + 1][j] >= lcs[i][j + 1]))
      out.push({ op: 'remove', text: x[i], fromLine: ++i });
    else out.push({ op: 'add', text: y[j], toLine: ++j });
  }
  return out;
}

/** "3 lignes ajoutées, 1 supprimée": the one-line summary of what changed between two texts. */
export function summarize(before: string, after: string): string {
  const h = lineDiff(before, after);
  const added = h.filter((x) => x.op === 'add').length;
  const removed = h.filter((x) => x.op === 'remove').length;
  if (!added && !removed) return 'Aucun changement de texte';
  const part = (n: number, one: string, many: string) => (n ? `${n} ${n > 1 ? many : one}` : '');
  return [
    part(added, 'ligne ajoutée', 'lignes ajoutées'),
    part(removed, 'ligne supprimée', 'lignes supprimées'),
  ]
    .filter(Boolean)
    .join(', ');
}
