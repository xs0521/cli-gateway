import MarkdownIt from 'markdown-it';

import { chunkText } from '../chunk.js';
import type { MarkdownTableMode } from '../types.js';

type ListState = {
  type: 'bullet' | 'ordered';
  index: number;
};

type LinkState = {
  href: string;
  labelStart: number;
};

type RenderEnv = {
  listStack: ListState[];
};

type MarkdownToken = {
  type: string;
  content?: string;
  children?: MarkdownToken[];
  attrs?: [string, string][];
  attrGet?: (name: string) => string | null;
};

export type MarkdownStyle =
  | 'bold'
  | 'italic'
  | 'strikethrough'
  | 'code'
  | 'code_block'
  | 'spoiler'
  | 'blockquote';

export type MarkdownStyleSpan = {
  start: number;
  end: number;
  style: MarkdownStyle;
};

export type MarkdownLinkSpan = {
  start: number;
  end: number;
  href: string;
};

export type MarkdownIR = {
  text: string;
  styles: MarkdownStyleSpan[];
  links: MarkdownLinkSpan[];
};

type OpenStyle = {
  style: MarkdownStyle;
  start: number;
};

type RenderTarget = {
  text: string;
  styles: MarkdownStyleSpan[];
  openStyles: OpenStyle[];
  links: MarkdownLinkSpan[];
  linkStack: LinkState[];
};

type TableCell = {
  text: string;
  styles: MarkdownStyleSpan[];
  links: MarkdownLinkSpan[];
};

type TableState = {
  headers: TableCell[];
  rows: TableCell[][];
  currentRow: TableCell[];
  currentCell: RenderTarget | null;
  inHeader: boolean;
};

type RenderState = RenderTarget & {
  env: RenderEnv;
  headingStyle: 'none' | 'bold';
  blockquotePrefix: string;
  enableSpoilers: boolean;
  tableMode: MarkdownTableMode;
  table: TableState | null;
  hasTables: boolean;
};

export type MarkdownParseOptions = {
  linkify?: boolean;
  enableSpoilers?: boolean;
  headingStyle?: 'none' | 'bold';
  blockquotePrefix?: string;
  autolink?: boolean;
  tableMode?: MarkdownTableMode;
};

function createMarkdownIt(options: MarkdownParseOptions): MarkdownIt {
  const md = new MarkdownIt({
    html: false,
    linkify: options.linkify ?? true,
    breaks: false,
    typographer: false,
  });
  md.enable('strikethrough');
  if (options.tableMode && options.tableMode !== 'off') {
    md.enable('table');
  } else {
    md.disable('table');
  }
  if (options.autolink === false) {
    md.disable('autolink');
  }
  return md;
}

function getAttr(token: MarkdownToken, name: string): string | null {
  if (token.attrGet) return token.attrGet(name);
  if (token.attrs) {
    for (const [key, value] of token.attrs) {
      if (key === name) return value;
    }
  }
  return null;
}

function createTextToken(base: MarkdownToken, content: string): MarkdownToken {
  return { ...base, type: 'text', content, children: undefined };
}

function applySpoilerTokens(tokens: MarkdownToken[]): void {
  for (const token of tokens) {
    if (token.children?.length) {
      applySpoilerTokens(token.children);
    }

    if (token.type === 'text' && typeof token.content === 'string') {
      const content = token.content;
      if (!content.includes('||')) continue;

      // Split "||spoiler||" markers into pseudo tokens:
      // spoiler_open, text, spoiler_close.
      const parts = content.split('||');
      if (parts.length < 3) continue;

      const children: MarkdownToken[] = [];
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i] ?? '';
        if (i % 2 === 1) {
          if (part) {
            children.push({ type: 'spoiler_open' });
            children.push({ type: 'text', content: part });
            children.push({ type: 'spoiler_close' });
          } else {
            // empty spoiler segment: keep literal markers
            children.push(createTextToken(token, '||'));
            children.push(createTextToken(token, '||'));
          }
        } else if (part) {
          children.push(createTextToken(token, part));
        }
      }

      token.type = 'inline';
      token.content = undefined;
      token.children = children;
    }
  }
}

function pushText(target: RenderTarget, text: string): void {
  if (!text) return;
  target.text += text;
}

function openStyle(target: RenderTarget, style: MarkdownStyle): void {
  target.openStyles.push({ style, start: target.text.length });
}

function closeStyle(target: RenderTarget, style: MarkdownStyle): void {
  for (let i = target.openStyles.length - 1; i >= 0; i -= 1) {
    const open = target.openStyles[i];
    if (!open || open.style !== style) continue;
    target.openStyles.splice(i, 1);
    if (open.start === target.text.length) return;
    target.styles.push({ style, start: open.start, end: target.text.length });
    return;
  }
}

function closeRemainingStyles(target: RenderTarget): void {
  const end = target.text.length;
  for (const open of target.openStyles) {
    if (open.start === end) continue;
    target.styles.push({ style: open.style, start: open.start, end });
  }
  target.openStyles = [];
}

function openLink(target: RenderTarget, href: string): void {
  target.linkStack.push({ href, labelStart: target.text.length });
}

function closeLink(target: RenderTarget): void {
  const open = target.linkStack.pop();
  if (!open) return;
  const end = target.text.length;
  if (end <= open.labelStart) return;
  target.links.push({ start: open.labelStart, end, href: open.href });
}

function startTable(state: RenderState): void {
  state.table = {
    headers: [],
    rows: [],
    currentRow: [],
    currentCell: null,
    inHeader: false,
  };
  state.hasTables = true;
}

function endTable(state: RenderState): void {
  state.table = null;
}

function startTableHeader(state: RenderState): void {
  if (!state.table) startTable(state);
  state.table!.inHeader = true;
}

function endTableHeader(state: RenderState): void {
  if (!state.table) return;
  state.table.inHeader = false;
}

function startTableRow(state: RenderState): void {
  if (!state.table) startTable(state);
  state.table!.currentRow = [];
}

function endTableRow(state: RenderState): void {
  if (!state.table) return;
  const row = state.table.currentRow;
  if (state.table.inHeader) {
    state.table.headers = row;
  } else {
    state.table.rows.push(row);
  }
  state.table.currentRow = [];
}

function startTableCell(state: RenderState): void {
  if (!state.table) startTable(state);
  state.table!.currentCell = {
    text: '',
    styles: [],
    openStyles: [],
    links: [],
    linkStack: [],
  };
}

function endTableCell(state: RenderState): void {
  if (!state.table?.currentCell) return;
  const cell = state.table.currentCell;
  closeRemainingStyles(cell);
  state.table.currentRow.push({
    text: cell.text.trim(),
    styles: cell.styles,
    links: cell.links,
  });
  state.table.currentCell = null;
}

function flushTableToText(state: RenderState): void {
  if (!state.table) return;

  // For now, keep tables as plain text with simple pipes.
  // (Telegram HTML has no table support.)
  const headers = state.table.headers;
  const rows = state.table.rows;

  const lines: string[] = [];
  if (headers.length) {
    lines.push(headers.map((c) => c.text).join(' | '));
    lines.push(headers.map(() => '---').join(' | '));
  }
  for (const row of rows) {
    lines.push(row.map((c) => c.text).join(' | '));
  }

  if (lines.length) {
    if (state.text && !state.text.endsWith('\n')) pushText(state, '\n');
    pushText(state, lines.join('\n'));
    pushText(state, '\n');
  }
}

function getActiveTarget(state: RenderState): RenderTarget {
  return state.table?.currentCell ?? state;
}

function renderTokens(tokens: MarkdownToken[], state: RenderState): void {
  for (const token of tokens) {
    const target = getActiveTarget(state);

    switch (token.type) {
      case 'inline': {
        if (token.children) renderTokens(token.children, state);
        break;
      }
      case 'text': {
        pushText(target, token.content ?? '');
        break;
      }
      case 'softbreak': {
        pushText(target, '\n');
        break;
      }
      case 'hardbreak': {
        pushText(target, '\n');
        break;
      }
      case 'paragraph_open': {
        break;
      }
      case 'paragraph_close': {
        pushText(target, '\n\n');
        break;
      }
      case 'heading_open': {
        if (state.headingStyle === 'bold') openStyle(target, 'bold');
        break;
      }
      case 'heading_close': {
        if (state.headingStyle === 'bold') closeStyle(target, 'bold');
        pushText(target, '\n\n');
        break;
      }
      case 'strong_open': {
        openStyle(target, 'bold');
        break;
      }
      case 'strong_close': {
        closeStyle(target, 'bold');
        break;
      }
      case 'em_open': {
        openStyle(target, 'italic');
        break;
      }
      case 'em_close': {
        closeStyle(target, 'italic');
        break;
      }
      case 's_open': {
        openStyle(target, 'strikethrough');
        break;
      }
      case 's_close': {
        closeStyle(target, 'strikethrough');
        break;
      }
      case 'code_inline': {
        openStyle(target, 'code');
        pushText(target, token.content ?? '');
        closeStyle(target, 'code');
        break;
      }
      case 'fence': {
        openStyle(target, 'code_block');
        pushText(target, token.content ?? '');
        closeStyle(target, 'code_block');
        pushText(target, '\n\n');
        break;
      }
      case 'blockquote_open': {
        openStyle(target, 'blockquote');
        if (state.blockquotePrefix) pushText(target, state.blockquotePrefix);
        break;
      }
      case 'blockquote_close': {
        closeStyle(target, 'blockquote');
        pushText(target, '\n');
        break;
      }
      case 'bullet_list_open': {
        state.env.listStack.push({ type: 'bullet', index: 0 });
        pushText(target, '\n');
        break;
      }
      case 'bullet_list_close': {
        state.env.listStack.pop();
        pushText(target, '\n');
        break;
      }
      case 'ordered_list_open': {
        state.env.listStack.push({ type: 'ordered', index: 0 });
        pushText(target, '\n');
        break;
      }
      case 'ordered_list_close': {
        state.env.listStack.pop();
        pushText(target, '\n');
        break;
      }
      case 'list_item_open': {
        const top = state.env.listStack.at(-1);
        if (top) top.index += 1;
        const prefix = top
          ? top.type === 'ordered'
            ? `${top.index}. `
            : '- '
          : '- ';
        pushText(target, prefix);
        break;
      }
      case 'list_item_close': {
        pushText(target, '\n');
        break;
      }
      case 'link_open': {
        const href = getAttr(token, 'href') ?? '';
        openLink(target, href);
        break;
      }
      case 'link_close': {
        closeLink(target);
        break;
      }
      case 'spoiler_open': {
        if (state.enableSpoilers) openStyle(target, 'spoiler');
        else pushText(target, '||');
        break;
      }
      case 'spoiler_close': {
        if (state.enableSpoilers) closeStyle(target, 'spoiler');
        else pushText(target, '||');
        break;
      }
      case 'table_open': {
        if (state.tableMode !== 'off') startTable(state);
        break;
      }
      case 'table_close': {
        if (state.tableMode !== 'off') {
          flushTableToText(state);
          endTable(state);
        }
        break;
      }
      case 'thead_open': {
        if (state.tableMode !== 'off') startTableHeader(state);
        break;
      }
      case 'thead_close': {
        if (state.tableMode !== 'off') endTableHeader(state);
        break;
      }
      case 'tr_open': {
        if (state.tableMode !== 'off') startTableRow(state);
        break;
      }
      case 'tr_close': {
        if (state.tableMode !== 'off') endTableRow(state);
        break;
      }
      case 'th_open':
      case 'td_open': {
        if (state.tableMode !== 'off') startTableCell(state);
        break;
      }
      case 'th_close':
      case 'td_close': {
        if (state.tableMode !== 'off') endTableCell(state);
        break;
      }
      default: {
        if (token.children) renderTokens(token.children, state);
        break;
      }
    }
  }
}

function clampStyleSpans(spans: MarkdownStyleSpan[], limit: number): MarkdownStyleSpan[] {
  return spans
    .map((span) => ({
      ...span,
      start: Math.max(0, Math.min(limit, span.start)),
      end: Math.max(0, Math.min(limit, span.end)),
    }))
    .filter((span) => span.end > span.start);
}

function clampLinkSpans(spans: MarkdownLinkSpan[], limit: number): MarkdownLinkSpan[] {
  return spans
    .map((span) => ({
      ...span,
      start: Math.max(0, Math.min(limit, span.start)),
      end: Math.max(0, Math.min(limit, span.end)),
    }))
    .filter((span) => span.end > span.start && Boolean(span.href));
}

function mergeStyleSpans(spans: MarkdownStyleSpan[]): MarkdownStyleSpan[] {
  if (spans.length <= 1) return spans;

  const sorted = [...spans].sort((a, b) => {
    if (a.style !== b.style) return a.style < b.style ? -1 : 1;
    if (a.start !== b.start) return a.start - b.start;
    return a.end - b.end;
  });

  const out: MarkdownStyleSpan[] = [];
  let current = sorted[0]!;
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]!;
    if (next.style === current.style && next.start <= current.end) {
      current = { ...current, end: Math.max(current.end, next.end) };
    } else {
      out.push(current);
      current = next;
    }
  }
  out.push(current);
  return out;
}

function sliceStyleSpans(
  spans: MarkdownStyleSpan[],
  start: number,
  end: number,
): MarkdownStyleSpan[] {
  if (spans.length === 0) return [];
  const out: MarkdownStyleSpan[] = [];
  for (const span of spans) {
    const sliceStart = Math.max(span.start, start);
    const sliceEnd = Math.min(span.end, end);
    if (sliceEnd > sliceStart) {
      out.push({ style: span.style, start: sliceStart - start, end: sliceEnd - start });
    }
  }
  return out;
}

function sliceLinkSpans(
  spans: MarkdownLinkSpan[],
  start: number,
  end: number,
): MarkdownLinkSpan[] {
  if (spans.length === 0) return [];
  const out: MarkdownLinkSpan[] = [];
  for (const span of spans) {
    const sliceStart = Math.max(span.start, start);
    const sliceEnd = Math.min(span.end, end);
    if (sliceEnd > sliceStart) {
      out.push({ start: sliceStart - start, end: sliceEnd - start, href: span.href });
    }
  }
  return out;
}

export function markdownToIR(markdown: string, options: MarkdownParseOptions = {}): MarkdownIR {
  return markdownToIRWithMeta(markdown, options).ir;
}

export function markdownToIRWithMeta(
  markdown: string,
  options: MarkdownParseOptions = {},
): { ir: MarkdownIR; hasTables: boolean } {
  const env: RenderEnv = { listStack: [] };
  const md = createMarkdownIt(options);
  const tokens = md.parse(markdown ?? '', env as unknown as object);
  if (options.enableSpoilers) applySpoilerTokens(tokens as MarkdownToken[]);

  const tableMode = options.tableMode ?? 'off';

  const state: RenderState = {
    text: '',
    styles: [],
    openStyles: [],
    links: [],
    linkStack: [],
    env,
    headingStyle: options.headingStyle ?? 'none',
    blockquotePrefix: options.blockquotePrefix ?? '',
    enableSpoilers: options.enableSpoilers ?? false,
    tableMode,
    table: null,
    hasTables: false,
  };

  renderTokens(tokens as MarkdownToken[], state);
  closeRemainingStyles(state);

  const trimmedText = state.text.trimEnd();
  const trimmedLength = trimmedText.length;

  let codeBlockEnd = 0;
  for (const span of state.styles) {
    if (span.style !== 'code_block') continue;
    if (span.end > codeBlockEnd) codeBlockEnd = span.end;
  }
  const finalLength = Math.max(trimmedLength, codeBlockEnd);
  const finalText =
    finalLength === state.text.length ? state.text : state.text.slice(0, finalLength);

  return {
    ir: {
      text: finalText,
      styles: mergeStyleSpans(clampStyleSpans(state.styles, finalLength)),
      links: clampLinkSpans(state.links, finalLength),
    },
    hasTables: state.hasTables,
  };
}

export function chunkMarkdownIR(ir: MarkdownIR, limit: number): MarkdownIR[] {
  if (!ir.text) return [];
  if (limit <= 0 || ir.text.length <= limit) return [ir];

  const chunks = chunkText(ir.text, limit);
  const results: MarkdownIR[] = [];
  let cursor = 0;

  chunks.forEach((chunk, index) => {
    if (!chunk) return;
    if (index > 0) {
      while (cursor < ir.text.length && /\s/.test(ir.text[cursor] ?? '')) {
        cursor += 1;
      }
    }
    const start = cursor;
    const end = Math.min(ir.text.length, start + chunk.length);
    results.push({
      text: chunk,
      styles: sliceStyleSpans(ir.styles, start, end),
      links: sliceLinkSpans(ir.links, start, end),
    });
    cursor = end;
  });

  return results;
}
