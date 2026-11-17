// A small YAML emitter and parser for the subset mdt writes (no dependencies):
// mappings, lists (of mappings or scalars), scalars (string, integer, float, boolean,
// null), single/double-quoted strings, block literals (| |- |+) for multi-line strings,
// empty [] / {}, and comments. parse(emit(x)) deep-equals x.
//
// Comments to emit next to a value: obj[COMMENTS] = {key: 'text'} (a symbol, so the
// comments never take part in comparisons). The parser drops comments.

export const COMMENTS = Symbol('yaml comments');

const RESERVED = /^(~|null|Null|NULL|true|True|TRUE|false|False|FALSE|y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF|\.inf|\.Inf|\.INF|-\.inf|\.nan|\.NaN|\.NAN|<<)$/;
const NUMBER = /^[-+]?(\d[\d_]*(\.\d*)?|\.\d+)([eE][-+]?\d+)?$|^0x[0-9a-fA-F]+$|^0o[0-7]+$/;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f\u2028\u2029\ufeff]/;

/** does a one-line string need quotes to stay a string? */
function needsQuotes(s) {
  return (
    s === '' ||
    s !== s.trim() ||
    /^[-?:,[\]{}#&*!|>'"%@`]/.test(s) ||
    /: |\s#|:$|\t/.test(s) ||
    RESERVED.test(s) ||
    NUMBER.test(s) ||
    /^\d{4}-\d\d-\d\d/.test(s) || // YAML 1.1 timestamps
    CONTROL.test(s)
  );
}

function quote(s) {
  if (CONTROL.test(s) || /[\r\n\t]/.test(s)) return JSON.stringify(s); // JSON escapes are valid YAML double-quoted escapes
  return `'${s.replace(/'/g, "''")}'`;
}

function scalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return Number.isNaN(v) ? '.nan' : v > 0 ? '.inf' : '-.inf';
    return String(v);
  }
  const s = String(v);
  return needsQuotes(s) ? quote(s) : s;
}

/** a multi-line string as a block literal, or null when it can't be one (CR, control characters, blank only) */
function blockLines(s, pad) {
  if (!s.includes('\n') || /\r/.test(s) || CONTROL.test(s) || !s.trim()) return null;
  let body = s;
  let chomp = '-';
  if (s.endsWith('\n')) {
    body = s.replace(/\n+$/, '');
    chomp = s.endsWith('\n\n') ? '+' : '';
  }
  const lines = body.split('\n');
  // an indentation indicator when the first line starts with a space
  const ind = /^ /.test(lines[0]) ? '2' : '';
  const out = lines.map(l => (l ? `${pad}  ${l}` : ''));
  if (chomp === '+') for (let i = body.length; i < s.length - 1; i++) out.push('');
  return {header: `|${ind}${chomp}`, lines: out};
}

const isMap = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const keyText = k => (needsQuotes(k) ? quote(k) : k);
const commentOf = (obj, k) => {
  const t = obj[COMMENTS]?.[k];
  return t === undefined || t === null || t === '' ? '' : `  # ${String(t).replace(/[\r\n]+/g, ' ')}`;
};

function emitValue(k, v, pad, out, comment) {
  if (Array.isArray(v)) {
    if (!v.length) return out.push(`${pad}${k}: []${comment}`);
    out.push(`${pad}${k}:${comment}`);
    return emitList(v, `${pad}  `, out);
  }
  if (isMap(v)) {
    if (!Object.keys(v).length) return out.push(`${pad}${k}: {}${comment}`);
    out.push(`${pad}${k}:${comment}`);
    return emitMap(v, `${pad}  `, out);
  }
  if (typeof v === 'string') {
    const b = blockLines(v, pad);
    if (b) return out.push(`${pad}${k}: ${b.header}${comment}`, ...b.lines);
  }
  out.push(`${pad}${k}: ${scalar(v)}${comment}`);
}

function emitMap(obj, pad, out) {
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) emitValue(keyText(k), v, pad, out, commentOf(obj, k));
}

function emitList(list, pad, out) {
  for (const item of list) {
    if (isMap(item) && Object.keys(item).length) {
      // first key on the "- " line, the rest below it
      const sub = [];
      emitMap(item, `${pad}  `, sub);
      out.push(`${pad}- ${sub[0].slice(pad.length + 2)}`, ...sub.slice(1));
    } else if (Array.isArray(item) || isMap(item)) {
      if (Array.isArray(item) && item.length) throw new Error('yaml: nested lists are not supported');
      out.push(`${pad}- ${Array.isArray(item) ? '[]' : '{}'}`);
    } else if (typeof item === 'string' && blockLines(item, pad)) {
      const b = blockLines(item, pad);
      out.push(`${pad}- ${b.header}`, ...b.lines);
    } else out.push(`${pad}- ${scalar(item)}`);
  }
}

/** YAML text of a mapping (top level), ending with a newline */
export function emit(obj) {
  if (!isMap(obj)) throw new Error('yaml: emit() takes a mapping');
  const out = [];
  emitMap(obj, '', out);
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------- parser

class YamlError extends Error {}

/** a line without its comment (a # at the start or after a space, outside quotes) */
function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") i++;
        else q = null;
      }
    } else if (q === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') q = null;
    } else if ((ch === "'" || ch === '"') && (i === 0 || /[\s:[{,-]/.test(line[i - 1]))) q = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).replace(/\s+$/, '');
  }
  return line.replace(/\s+$/, '');
}

function unquoteDouble(s, where) {
  try {
    return JSON.parse(s.replace(/\\x([0-9a-fA-F]{2})/g, '\\u00$1').replace(/\\([ /])/g, '$1').replace(/\\e/g, '\\u001b').replace(/\\0/g, '\\u0000'));
  } catch {
    throw new YamlError(`${where}: bad double-quoted string ${s}`);
  }
}

/** a scalar written on one line */
function parseScalar(text, where) {
  const s = text.trim();
  if (s.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(s)) throw new YamlError(`${where}: unterminated or multi-line single-quoted string`);
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(s)) throw new YamlError(`${where}: unterminated or multi-line double-quoted string`);
    return unquoteDouble(s, where);
  }
  if (s === '[]') return [];
  if (s === '{}') return {};
  if (/^[[{]/.test(s)) throw new YamlError(`${where}: flow collections other than [] and {} are not supported`);
  if (/^[&*!]/.test(s)) throw new YamlError(`${where}: anchors, aliases and tags are not supported`);
  if (s === '' || s === '~' || /^(null|Null|NULL)$/.test(s)) return null;
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (/^[-+]?\d+$/.test(s)) {
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : s;
  }
  if (/^[-+]?(\d+\.\d*|\.\d+|\d+)([eE][-+]?\d+)?$/.test(s)) return Number(s);
  if (/^[-+]?\.(inf|Inf|INF)$/.test(s)) return s.startsWith('-') ? -Infinity : Infinity;
  if (/^\.(nan|NaN|NAN)$/.test(s)) return NaN;
  return s;
}

/** parse YAML text (the subset emit() writes, plus the usual hand-written variants of it) */
export function parse(text, name = 'yaml') {
  const raw = String(text).replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').split('\n');
  const blankOrComment = l => /^\s*(#.*)?$/.test(l);
  // a leading "---" (document start) is not content
  const start = raw.findIndex(l => !blankOrComment(l));
  if (start >= 0 && /^---\s*(#.*)?$/.test(raw[start])) raw[start] = '';
  let i = 0;
  const where = n => `${name}:${n + 1}`;
  /** index of the next line that is not blank or a comment (block scalars read raw lines themselves) */
  const meaningful = k => {
    while (k < raw.length && blankOrComment(raw[k])) k++;
    return k;
  };
  const indentOf = l => {
    const m = l.match(/^( *)(\t?)/);
    if (m[2]) throw new YamlError(`${where(i)}: tabs are not allowed for indentation`);
    return m[1].length;
  };

  function blockScalar(header, parentIndent, n) {
    const m = header.match(/^\|([1-9])?([-+])?$|^\|([-+])([1-9])$/);
    if (!m) throw new YamlError(`${where(n)}: only literal block scalars (| |- |+) are supported`);
    const explicit = Number(m[1] || m[4] || 0);
    const chomp = m[2] || m[3] || '';
    const lines = [];
    let k = n + 1;
    let ind = explicit ? parentIndent + explicit : null;
    while (k < raw.length) {
      const l = raw[k];
      if (/^ *$/.test(l)) {
        lines.push(ind !== null && l.length > ind ? l.slice(ind) : ''); // spaces beyond the indentation are content
        k++;
        continue;
      }
      const li = l.match(/^ */)[0].length;
      if (ind === null) {
        if (li <= parentIndent) break;
        ind = li;
      }
      if (li < ind) break;
      lines.push(l.slice(ind));
      k++;
    }
    // trailing blank lines belong to the chomping, not the content
    let trailing = 0;
    while (lines.length && lines[lines.length - 1] === '') {
      lines.pop();
      trailing++;
    }
    let s = lines.join('\n');
    if (chomp === '+') s += '\n'.repeat(trailing + (lines.length ? 1 : 0));
    else if (chomp === '' && lines.length) s += '\n';
    i = k;
    return s;
  }

  /** the value after "key:" or "- " (rest = text after it on the same line) */
  function valueAfter(rest, ownIndent, n) {
    const r = stripComment(rest).trim();
    if (r.startsWith('|') || r.startsWith('>')) return blockScalar(r, ownIndent, n);
    i = n + 1;
    if (r !== '') return parseScalar(r, where(n));
    // nested block on the following lines: deeper, or a list at the same indent
    const k = meaningful(i);
    if (k >= raw.length) return null;
    const ind = indentOf(raw[k]);
    const isItem = /^ *-( |$)/.test(raw[k]);
    if (ind > ownIndent || (ind === ownIndent && isItem && !inList)) {
      i = k;
      return node(ind);
    }
    return null;
  }

  let inList = false;

  function node(indent) {
    const k = meaningful(i);
    i = k;
    if (k >= raw.length) return null;
    return /^ *-( |$)/.test(raw[k]) ? list(indent) : map(indent);
  }

  function map(indent) {
    const out = {};
    const saved = inList;
    inList = false;
    for (;;) {
      const k = meaningful(i);
      if (k >= raw.length) break;
      const l = raw[k];
      const ind = indentOf(l);
      if (ind < indent) break;
      if (ind > indent) throw new YamlError(`${where(k)}: unexpected indentation`);
      if (/^ *-( |$)/.test(l)) break; // a list at the parent's indent
      const body = l.slice(ind);
      const m = body.match(/^('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^\s'"#][^:#]*?)\s*:(?:\s+(.*)|$)/);
      if (!m) throw new YamlError(`${where(k)}: expected "key: value"`);
      const key = m[1].startsWith("'") || m[1].startsWith('"') ? parseScalar(m[1], where(k)) : m[1];
      if (Object.prototype.hasOwnProperty.call(out, key)) throw new YamlError(`${where(k)}: duplicate key ${key}`);
      out[key] = valueAfter(m[2] ?? '', indent, k);
    }
    inList = saved;
    return out;
  }

  function list(indent) {
    const out = [];
    const saved = inList;
    for (;;) {
      const k = meaningful(i);
      if (k >= raw.length) break;
      const l = raw[k];
      const ind = indentOf(l);
      if (ind < indent || !/^ *-( |$)/.test(l)) {
        if (ind > indent) throw new YamlError(`${where(k)}: unexpected indentation`);
        break;
      }
      if (ind > indent) throw new YamlError(`${where(k)}: unexpected indentation`);
      const rest = l.slice(ind + 1);
      const r = stripComment(rest).trim();
      if (/^('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^\s'"#|>[{][^:#]*?)\s*:(\s|$)/.test(r)) {
        // "- key: value": a mapping whose keys sit at the column after "- "
        const col = ind + 1 + rest.match(/^ */)[0].length;
        raw[k] = ' '.repeat(col) + rest.slice(rest.match(/^ */)[0].length);
        i = k;
        inList = true;
        out.push(map(col));
        inList = saved;
      } else {
        inList = true;
        out.push(valueAfter(rest, ind, k));
        inList = saved;
      }
    }
    return out;
  }

  try {
    const k = meaningful(0);
    if (k >= raw.length) return {};
    i = k;
    const ind = indentOf(raw[k]);
    const doc = node(ind);
    const rest = meaningful(i);
    if (rest < raw.length && !/^\.\.\.\s*$/.test(raw[rest])) throw new YamlError(`${where(rest)}: unexpected content`);
    return doc;
  } catch (e) {
    if (e instanceof YamlError) throw new Error(e.message);
    throw e;
  }
}

/** deep equality of parsed YAML values (key order ignored, comments never part of it) */
export function equal(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return Number.isNaN(a) && Number.isNaN(b);
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, k) => equal(x, b[k]));
  if (isMap(a) && isMap(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && equal(a[k], b[k]));
  }
  return false;
}
