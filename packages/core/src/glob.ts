/**
 * Glob matching and glob-overlap detection for workspace resource locks.
 *
 * Supported syntax: `**` (any number of path segments), `*` (any chars within a
 * segment), `?` (one char), `{a,b}` (alternatives), `[...]` (character class;
 * treated as "any one char" for overlap purposes, which is conservative).
 *
 * Overlap detection is conservative: it may report an overlap that cannot really
 * happen (only with character classes), but it never misses a real one. For
 * locking, a false "overlap" just means waiting; a missed one would be a bug.
 */

export function normalizePath(p: string): string {
  let s = p.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (s.startsWith('./')) s = s.slice(2);
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  if (s.startsWith('/')) s = s.slice(1);
  return s;
}

/** Expand `{a,b}` alternatives (nested braces supported). */
export function expandBraces(pattern: string): string[] {
  const start = pattern.indexOf('{');
  if (start === -1) return [pattern];
  let depth = 0;
  let end = -1;
  for (let i = start; i < pattern.length; i++) {
    if (pattern[i] === '{') depth++;
    else if (pattern[i] === '}') {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) return [pattern];
  const inner = pattern.slice(start + 1, end);
  const parts: string[] = [];
  let buf = '';
  depth = 0;
  for (const ch of inner) {
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(buf);
      buf = '';
    } else buf += ch;
  }
  parts.push(buf);
  const prefix = pattern.slice(0, start);
  const suffix = pattern.slice(end + 1);
  return parts.flatMap((p) => expandBraces(prefix + p + suffix));
}

type Tok = { kind: 'lit'; ch: string } | { kind: 'any' } | { kind: 'star' } | { kind: 'class'; set: string; negate: boolean };

function tokenizeSegment(seg: string): Tok[] {
  const toks: Tok[] = [];
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === '*') {
      if (toks.at(-1)?.kind !== 'star') toks.push({ kind: 'star' });
    } else if (ch === '?') toks.push({ kind: 'any' });
    else if (ch === '[') {
      const close = seg.indexOf(']', i + 2);
      if (close === -1) toks.push({ kind: 'lit', ch });
      else {
        let body = seg.slice(i + 1, close);
        const negate = body.startsWith('!') || body.startsWith('^');
        if (negate) body = body.slice(1);
        toks.push({ kind: 'class', set: expandClass(body), negate });
        i = close;
      }
    } else if (ch === '\\' && i + 1 < seg.length) {
      toks.push({ kind: 'lit', ch: seg[++i] });
    } else toks.push({ kind: 'lit', ch });
  }
  return toks;
}

function expandClass(body: string): string {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i + 1] === '-' && i + 2 < body.length) {
      const a = body.charCodeAt(i);
      const b = body.charCodeAt(i + 2);
      for (let c = a; c <= b; c++) out += String.fromCharCode(c);
      i += 2;
    } else out += body[i];
  }
  return out;
}

function tokMatchesChar(t: Tok, ch: string): boolean {
  if (t.kind === 'lit') return t.ch === ch;
  if (t.kind === 'any') return true;
  if (t.kind === 'class') return t.negate ? !t.set.includes(ch) : t.set.includes(ch);
  return true;
}

function segmentMatch(toks: Tok[], s: string): boolean {
  const memo = new Map<string, boolean>();
  const go = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let r: boolean;
    if (i === toks.length) r = j === s.length;
    else if (toks[i].kind === 'star') r = go(i + 1, j) || (j < s.length && go(i, j + 1));
    else r = j < s.length && tokMatchesChar(toks[i], s[j]) && go(i + 1, j + 1);
    memo.set(key, r);
    return r;
  };
  return go(0, 0);
}

function splitPattern(p: string): string[] {
  const n = normalizePath(p);
  return n === '' ? [] : n.split('/');
}

/** Does `path` match `pattern`? */
export function globMatch(pattern: string, path: string): boolean {
  const target = splitPattern(path);
  return expandBraces(pattern).some((alt) => {
    const segs = splitPattern(alt);
    const memo = new Map<string, boolean>();
    const go = (i: number, j: number): boolean => {
      const key = `${i},${j}`;
      const hit = memo.get(key);
      if (hit !== undefined) return hit;
      let r: boolean;
      if (i === segs.length) r = j === target.length;
      else if (segs[i] === '**') r = go(i + 1, j) || (j < target.length && go(i, j + 1));
      else r = j < target.length && segmentMatch(tokenizeSegment(segs[i]), target[j]) && go(i + 1, j + 1);
      memo.set(key, r);
      return r;
    };
    return go(0, 0);
  });
}

/** Could some single path segment be matched by both segment patterns? */
function segmentsOverlap(a: Tok[], b: Tok[]): boolean {
  const memo = new Map<string, boolean>();
  const go = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let r = false;
    if (i === a.length && j === b.length) r = true;
    else if (i < a.length && a[i].kind === 'star') {
      // star matches empty, or eats one char that b's next token produces
      r = go(i + 1, j) || (j < b.length && (b[j].kind === 'star' ? go(i, j + 1) : go(i, j + 1)));
    } else if (j < b.length && b[j].kind === 'star') {
      r = go(i, j + 1) || (i < a.length && go(i + 1, j));
    } else if (i < a.length && j < b.length) {
      r = charTokensOverlap(a[i], b[j]) && go(i + 1, j + 1);
    }
    memo.set(key, r);
    return r;
  };
  return go(0, 0);
}

function charTokensOverlap(x: Tok, y: Tok): boolean {
  if (x.kind === 'lit' && y.kind === 'lit') return x.ch === y.ch;
  if (x.kind === 'lit') return tokMatchesChar(y, x.ch);
  if (y.kind === 'lit') return tokMatchesChar(x, y.ch);
  if (x.kind === 'class' && y.kind === 'class' && !x.negate && !y.negate) {
    for (const c of x.set) if (y.set.includes(c)) return true;
    return false;
  }
  return true; // any/any, any/class, negated classes: conservative
}

/** Is there at least one path matched by both globs? */
export function globsOverlap(a: string, b: string): boolean {
  for (const altA of expandBraces(a)) {
    for (const altB of expandBraces(b)) {
      if (segmentListsOverlap(splitPattern(altA), splitPattern(altB))) return true;
    }
  }
  return false;
}

function segmentListsOverlap(a: string[], b: string[]): boolean {
  const memo = new Map<string, boolean>();
  const go = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let r = false;
    if (i === a.length && j === b.length) r = true;
    else if (i < a.length && a[i] === '**') r = go(i + 1, j) || (j < b.length && go(i, j + 1));
    else if (j < b.length && b[j] === '**') r = go(i, j + 1) || (i < a.length && go(i + 1, j));
    else if (i < a.length && j < b.length) r = segmentsOverlap(tokenizeSegment(a[i]), tokenizeSegment(b[j])) && go(i + 1, j + 1);
    memo.set(key, r);
    return r;
  };
  return go(0, 0);
}

/**
 * Match a dot-separated action name against a policy pattern.
 * `payment.*` matches `payment.refund`; `payment.**` matches `payment.card.charge`;
 * `*` alone matches any single-segment action.
 */
export function actionMatches(pattern: string, action: string): boolean {
  return globMatch(pattern.replace(/\./g, '/'), action.replace(/\./g, '/'));
}

/** Higher = more specific. Used to pick the best policy when several match. */
export function patternSpecificity(pattern: string): number {
  let score = 0;
  for (const seg of pattern.split('.')) {
    if (seg === '**') score += 1;
    else if (seg.includes('*') || seg.includes('?')) score += 10;
    else score += 100;
  }
  return score;
}
