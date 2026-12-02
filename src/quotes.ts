// What a quote must match. Blygger checks a partial quote against the source's
// text content at publish (spec 0.4 §10.2), so this mirrors `selectionText` in
// blygger-studio's src/markdown.ts (MIT). Studio's /preview stays the authority;
// this one only lets the page warn without a round trip.

const BLOCK = /<\/?(?:p|h[1-6]|li|ul|ol|dl|dt|dd|blockquote|pre|div|table|thead|tbody|tfoot|tr|td|th|figure|figcaption|section|article|aside|header|footer|details|summary)\b[^>]*>|<(?:br|hr)\b[^>]*>/gi;

const decode = (s: string) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&nbsp;/g, ' ').replace(/&hellip;/g, '…').replace(/&mdash;/g, '—').replace(/&ndash;/g, '–')
  .replace(/&ldquo;|&rdquo;/g, '"').replace(/&lsquo;|&rsquo;/g, "'").replace(/&amp;/g, '&');

const lines = (parts: string[]) => parts.map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');

/** The text a quote of `html` is checked against, one line per block. */
export const quotableText = (html: string): string => lines(decode(
  html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '').replace(BLOCK, '\0').replace(/<[^>]+>/g, ''),
).split('\0'));

/** Selected text in the same form. */
export const normalizeSelection = (text: string): string => lines(text.split('\n'));

/** A selection as the blockquote attached to its directive. */
export const quoteLines = (selection: string): string => selection.split('\n').map(l => `> ${l}`).join('\n>\n');

const DIRECTIVE = /^\s*!\[\[([0-9a-z]{26})(?:[ \t]*\|[^\]\n]*)?\]\]\s*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

export interface Quote { id: string; line: number; selection: string | null }

/** Each directive in a draft and the passage attached to it, if any. */
export function quotes(md: string): Quote[] {
  const rows = md.split('\n');
  const found: Quote[] = [];
  let fence = '';
  for (let i = 0; i < rows.length; i++) {
    const mark = FENCE.exec(rows[i])?.[1];
    if (mark) { if (!fence) fence = mark; else if (mark.startsWith(fence)) fence = ''; continue; }
    const id = fence ? undefined : DIRECTIVE.exec(rows[i])?.[1];
    if (!id) continue;
    const line = i + 1;
    const quoted: string[] = [];
    while (i + 1 < rows.length && /^\s*>/.test(rows[i + 1])) quoted.push(rows[++i].replace(/^\s*>\s?/, ''));
    found.push({ id, line, selection: quoted.length ? normalizeSelection(quoted.join('\n')) : null });
  }
  return found;
}

/** The quotes whose passage is not in the source we hold. */
export const brokenQuotes = (md: string, sourceText: (id: string) => string | undefined): Quote[] =>
  quotes(md).filter(q => {
    const text = sourceText(q.id);
    return q.selection !== null && text !== undefined && !text.includes(q.selection);
  });
