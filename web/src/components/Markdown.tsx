import { memo, type ReactNode } from 'react';

// A small Markdown renderer for the reports workers hand in. It builds React elements directly
// (never raw HTML), so a report can't inject markup. Covers what Claude's final messages use:
// headings, paragraphs, bullet/numbered/task lists (nested by indent), fenced code, blockquotes,
// tables, horizontal rules, and inline code, bold, italic, strikethrough and links.

const SAFE_URL = /^(https?:|mailto:)/i;

/** Inline formatting: `code`, **bold**, *italic*, ~~strike~~, [text](url), bare URLs. */
function inline(text: string, key = 'i'): ReactNode[] {
  const out: ReactNode[] = [];
  const re =
    /(`+)([\s\S]*?[^`])\1(?!`)|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~|\*([^*\s][^*]*?)\*|(?<![\w])_([^_\s][^_]*?)_(?![\w])|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
  let last = 0;
  let n = 0;
  for (let m; (m = re.exec(text)); ) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}-${n++}`;
    if (m[2] !== undefined) out.push(<code key={k}>{m[2].trim() || m[2]}</code>);
    else if (m[3] !== undefined || m[4] !== undefined) out.push(<strong key={k}>{inline(m[3] ?? m[4], k)}</strong>);
    else if (m[5] !== undefined) out.push(<del key={k}>{inline(m[5], k)}</del>);
    else if (m[6] !== undefined || m[7] !== undefined) out.push(<em key={k}>{inline(m[6] ?? m[7], k)}</em>);
    else if (m[8] !== undefined) {
      const href = m[9];
      out.push(
        SAFE_URL.test(href) ? (
          <a key={k} href={href} target="_blank" rel="noreferrer noopener">
            {inline(m[8], k)}
          </a>
        ) : (
          <span key={k}>{inline(m[8], k)}</span>
        ),
      );
    } else if (m[10] !== undefined)
      out.push(
        <a key={k} href={m[10]} target="_blank" rel="noreferrer noopener">
          {m[10]}
        </a>,
      );
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Inline text with single newlines kept as line breaks. */
function lines(text: string, key: string): ReactNode[] {
  return text.split('\n').flatMap((l, i) => (i ? [<br key={`${key}-br${i}`} />, ...inline(l, `${key}-${i}`)] : inline(l, `${key}-${i}`)));
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const indentOf = (l: string) => l.replace(/\t/g, '    ').match(/^ */)![0].length;

function splitRow(row: string): string[] {
  return row
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));
}

function blocks(src: string[], key: string): ReactNode[] {
  const out: ReactNode[] = [];
  let i = 0;
  let n = 0;
  const isBlank = (l: string | undefined) => l === undefined || l.trim() === '';

  while (i < src.length) {
    const line = src[i];
    const k = `${key}-${n++}`;

    if (isBlank(line)) {
      i++;
      continue;
    }

    // Fenced code
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)/);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < src.length && !src[i].trim().startsWith(fence[1])) body.push(src[i++]);
      i++;
      out.push(
        <pre key={k} data-lang={fence[2] || undefined}>
          <code>{body.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    // Heading
    const h = line.match(/^\s*(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) {
      const level = Math.min(h[1].length + 1, 6) as 2 | 3 | 4 | 5 | 6; // the dialog already has the title
      const Tag = `h${level}` as const;
      out.push(<Tag key={k}>{inline(h[2], k)}</Tag>);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push(<hr key={k} />);
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < src.length && /^\s*>/.test(src[i])) body.push(src[i++].replace(/^\s*>\s?/, ''));
      out.push(<blockquote key={k}>{blocks(body, k)}</blockquote>);
      continue;
    }

    // Table: header row, then a |---|---| separator
    if (line.includes('|') && i + 1 < src.length && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(src[i + 1])) {
      const head = splitRow(line);
      const align = splitRow(src[i + 1]).map((c) =>
        c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : undefined,
      );
      i += 2;
      const rows: string[][] = [];
      while (i < src.length && src[i].includes('|') && !isBlank(src[i])) rows.push(splitRow(src[i++]));
      out.push(
        <div key={k} className="md-table">
          <table>
            <thead>
              <tr>
                {head.map((c, j) => (
                  <th key={j} style={{ textAlign: align[j] }}>
                    {inline(c, `${k}-h${j}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {head.map((_, j) => (
                    <td key={j} style={{ textAlign: align[j] }}>
                      {inline(r[j] ?? '', `${k}-${ri}-${j}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // List (nested items are gathered by indentation and rendered recursively)
    const li = line.match(LIST_ITEM);
    if (li) {
      const base = indentOf(line);
      const ordered = /\d/.test(li[2]);
      const items: string[][] = [];
      while (i < src.length) {
        const l = src[i];
        const m = l.match(LIST_ITEM);
        if (m && indentOf(l) <= base + 1 && /\d/.test(m[2]) === ordered) {
          items.push([m[3]]);
          i++;
        } else if (items.length && !isBlank(l) && (indentOf(l) > base || !LIST_ITEM.test(l)) && !/^\s*(#|```|~~~|>)/.test(l)) {
          // continuation or nested content; strip the item's indent
          items[items.length - 1].push(l.slice(Math.min(indentOf(l), base + 2)));
          i++;
        } else if (isBlank(l) && i + 1 < src.length && (LIST_ITEM.test(src[i + 1]) || indentOf(src[i + 1]) > base)) {
          i++; // a blank line between items keeps the list going
        } else break;
      }
      const start = ordered ? parseInt(li[2], 10) : undefined;
      const Tag = ordered ? 'ol' : 'ul';
      out.push(
        <Tag key={k} start={start !== 1 ? start : undefined}>
          {items.map(([first, ...rest], j) => {
            const task = first.match(/^\[([ xX])\]\s+(.*)$/);
            const ik = `${k}-${j}`;
            const nested = rest.some((r) => LIST_ITEM.test(r) || /^\s*(```|~~~|>)/.test(r));
            const head = task ? task[2] : first;
            return (
              <li key={j} className={task ? 'task' : undefined}>
                {task && <input type="checkbox" checked={task[1] !== ' '} readOnly tabIndex={-1} />}
                {nested ? (
                  <>
                    {inline(head, ik)}
                    {blocks(rest, ik)}
                  </>
                ) : (
                  lines([head, ...rest.map((r) => r.trim())].join('\n'), ik)
                )}
              </li>
            );
          })}
        </Tag>,
      );
      continue;
    }

    // Paragraph: runs until a blank line or the start of another block
    const para: string[] = [];
    while (
      i < src.length &&
      !isBlank(src[i]) &&
      !(para.length && /^\s*(#{1,6}\s|```|~~~|>|([-*+]|\d+[.)])\s)/.test(src[i]))
    )
      para.push(src[i++].trim());
    out.push(<p key={k}>{lines(para.join('\n'), k)}</p>);
  }
  return out;
}

/** Memoised: a report is only parsed again when its text changes, not on every update around it. */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return <div className={className ? `md ${className}` : 'md'}>{blocks(text.replace(/\r\n?/g, '\n').split('\n'), 'md')}</div>;
});

/** Plain-text preview of a Markdown string, for one-line snippets. */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/gm, '')
    .replace(/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/gm, '')
    .replace(/\|/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|\W)[*_](\S[^*_]*?)[*_](?=\W|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}
