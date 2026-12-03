/**
 * Codec for the Arrange payload embedded in an Outlook event body.
 *
 * The payload is JSON fenced between two markers inside a `<pre>` block. The
 * event body is HTML owned by Outlook once written, so neither the framing nor
 * the whitespace can be assumed to survive untouched. Everything here is pure
 * so the round-trip can be tested without a DOM or a network.
 *
 * Relative imports only: this module is compiled by tsconfig.test.json and run
 * directly on Node, which does not resolve the `@/` path alias.
 */

export const ARRANGE_DATA_START_MARKER = '====ArrangeDataStart====';
export const ARRANGE_DATA_END_MARKER = '====ArrangeDataEnd====';

export function hasExternalBodyContent(text: string, html?: string): boolean {
  if (html && (
    /<(?:img|svg|video|audio|object|iframe|hr|input|canvas|math|embed|button|table|v:[\w.-]+|o:OLEObject)\b/i.test(html) ||
    /<[^>]+\s(?:background|poster|src|srcset)\s*=/i.test(html) ||
    (html.match(/<style\b[^>]*>[\s\S]*?<\/style>|<[^>]+>/gi) ?? [])
      .some(markup => /\burl\s*\(/i.test(
        markup.replace(/\burl\s*\(\s*(['"]?)#default#VML\1\s*\)/gi, ''),
      )) ||
    (html.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
      .match(/<!--\s*\[if\b[\s\S]*?<!\[endif\]\s*-->/gi) ?? [])
      .some(block => block.replace(
        /^<!--\s*\[if[^\]]*\]>|<!\[endif\]\s*-->$|<[^>]*>|&(?:nbsp|#160|#x[aA]0);/gi, '',
      ).trim().length > 0)
  )) return true;
  const start = text.indexOf(ARRANGE_DATA_START_MARKER);
  const end = text.lastIndexOf(ARRANGE_DATA_END_MARKER);
  if (start < 0 || end < start) return text.trim().length > 0;
  return text.slice(0, start).trim().length > 0 ||
    text.slice(end + ARRANGE_DATA_END_MARKER.length).trim().length > 0;
}

/** Shared prefix of both markers — the only part we need to neutralise. */
const MARKER_PREFIX = '====ArrangeData';

/**
 * `\u0041` is the JSON escape for `A`. Swapping the literal `A` for its escape
 * keeps the parsed string byte-identical while ensuring the serialised text
 * can never contain a sequence that looks like a marker.
 */
const ESCAPED_MARKER_PREFIX = '====\\u0041rrangeData';

export type ArrangePayloadResult<T> =
  | { status: 'ok'; data: T }
  /** No Arrange payload at all — e.g. an event created directly in Outlook. */
  | { status: 'absent' }
  /** Markers present but the payload could not be read. Never treat as empty. */
  | { status: 'corrupt'; reason: string };

/**
 * Characters HTML normalisation adds or rewrites, which a reader must strip
 * before parsing. Escaping them on write means any literal occurrence found on
 * read came from Outlook, never from the user's own content.
 */
const NORMALIZATION_SENSITIVE_REGEX = /[\u00A0\u200B-\u200D\uFEFF]/g;

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Repairs the characters HTML normalisation introduces, outside string literals.
 *
 * Outlook rewrites runs of spaces as `&nbsp;`, which decodes to U+00A0. That is
 * not legal JSON whitespace, so an unnormalised payload fails to parse outright.
 * Inside a string, however, both U+00A0 and the zero-width characters are
 * perfectly legal — so damage that actually breaks parsing can only sit outside
 * one. Rewriting string contents to make an unrelated break parse would alter
 * the user's own text: a typed nonbreaking space in `10 000 €`, or the joiner
 * that holds an emoji sequence together.
 */
function repairOutsideStrings(text: string, repair: (ch: string) => string): string {
  let out = '';
  let inString = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        out += ch + (text[i + 1] ?? '');
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    out += repair(ch);
  }

  return out;
}

function repairNbsp(text: string): string {
  return repairOutsideStrings(text, ch => (ch === '\u00A0' ? ' ' : ch));
}

function stripZeroWidth(text: string): string {
  return repairOutsideStrings(text, ch => (ZERO_WIDTH_REGEX.test(ch) ? '' : ch));
}

const ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF]/;

/** Serialises a payload into the `<pre>`-fenced HTML body Outlook stores. */
export function serializeArrangeBody(value: unknown): string {
  // Not pretty-printed: indentation runs are exactly what HTML normalisation
  // rewrites as `&nbsp;`, and nothing reads this by eye.
  const json = JSON.stringify(value);
  const fenced = json
    .split(MARKER_PREFIX)
    .join(ESCAPED_MARKER_PREFIX)
    .replace(NORMALIZATION_SENSITIVE_REGEX, escapeAsJsonUnicode)
    // Space runs inside the user's own content are what Outlook rewrites as
    // `&nbsp;`. Escaping them leaves the serialised text with nothing to
    // rewrite, so a payload written by this version is never damaged and a
    // reader never has to guess whether a space run was ours or Outlook's.
    .replace(/ {2,}/g, run => escapeAsJsonUnicode(' ').repeat(run.length));
  return `<pre>${ARRANGE_DATA_START_MARKER}\n${escapeHtml(fenced)}\n${ARRANGE_DATA_END_MARKER}</pre>`;
}

export function replaceArrangePayload(html: string, value: unknown): string {
  const visible = html.replace(
    /<!--[\s\S]*?-->|<(head|style|script|title)\b[^>]*>[\s\S]*?<\/\1>|<[^>]*>/gi,
    markup => ' '.repeat(markup.length),
  );
  const start = visible.indexOf(ARRANGE_DATA_START_MARKER);
  const end = visible.indexOf(ARRANGE_DATA_END_MARKER);
  if (start < 0 || end < start ||
      html.indexOf(ARRANGE_DATA_START_MARKER) !== start ||
      html.indexOf(ARRANGE_DATA_END_MARKER) !== end ||
      html.indexOf(ARRANGE_DATA_START_MARKER, start + ARRANGE_DATA_START_MARKER.length) >= 0 ||
      html.indexOf(ARRANGE_DATA_END_MARKER, end + ARRANGE_DATA_END_MARKER.length) >= 0 ||
      /[<>]/.test(html.slice(start, end).replace(/<br\s*\/?>/gi, ''))) {
    throw new Error('The saved HTML payload cannot be safely replaced. Its order was not changed.');
  }
  return html.slice(0, start) + serializeArrangeBody(value).slice('<pre>'.length, -'</pre>'.length) +
    html.slice(end + ARRANGE_DATA_END_MARKER.length);
}

function escapeAsJsonUnicode(ch: string): string {
  return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

/**
 * Reads the payload out of an event body that has already been reduced to
 * plain text (entities decoded, tags stripped).
 */
export function parseArrangeBody<T>(text: string): ArrangePayloadResult<T> {
  const startIndex = text.indexOf(ARRANGE_DATA_START_MARKER);
  if (startIndex === -1) {
    // A closing marker on its own means a payload was written and its opening
    // marker was damaged. Reporting "absent" would let a write replace it.
    return text.includes(ARRANGE_DATA_END_MARKER)
      ? { status: 'corrupt', reason: 'opening marker is missing' }
      : { status: 'absent' };
  }

  const payloadStart = startIndex + ARRANGE_DATA_START_MARKER.length;

  // `lastIndexOf`, not `indexOf`: content that merely mentions the end marker
  // would otherwise truncate the payload and look like corruption.
  const endIndex = text.lastIndexOf(ARRANGE_DATA_END_MARKER);
  if (endIndex === -1 || endIndex < payloadStart) {
    return { status: 'corrupt', reason: 'closing marker is missing' };
  }

  // Repair is a fallback, never a first step: a payload that already parses is
  // returned as-is. A nonbreaking space inside a string is legal JSON and is
  // indistinguishable from one the user typed, and guessing wrong changes what
  // the remark means — four leading nbsp are an indented paragraph, four spaces
  // are a code block. Leaving legacy damage visible is recoverable by hand;
  // silently rewriting it is not. Payloads written by this version escape nbsp,
  // zero-width characters and space runs, so they can never acquire it.
  const raw = text.slice(payloadStart, endIndex).trim();
  if (!raw) return { status: 'corrupt', reason: 'payload is empty' };

  const parsed =
    tryParse<T>(raw)
    ?? tryParse<T>(repairNbsp(raw))
    ?? tryParse<T>(stripZeroWidth(repairNbsp(raw)));
  if (!parsed) {
    return { status: 'corrupt', reason: describeJsonError(raw) };
  }
  if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return { status: 'corrupt', reason: 'payload is not an object' };
  }
  return { status: 'ok', data: parsed.value };
}

function tryParse<T>(json: string): { value: T } | null {
  try {
    return { value: JSON.parse(json) as T };
  } catch {
    return null;
  }
}

function describeJsonError(json: string): string {
  try {
    JSON.parse(json);
    return 'payload is not valid JSON';
  } catch (error) {
    return error instanceof Error ? error.message : 'payload is not valid JSON';
  }
}
