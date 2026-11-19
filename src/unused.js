import { macros } from '../../../../macros/macro-system.js';
import { nodeRange, walkNodes } from './trace.js';

const { registry, cstWalker, parser } = macros;

// what a variable macro does with the variable named in its first argument
const MACRO_USE = {
    setvar: ['local', 'write'],
    addvar: ['local', 'write'],
    setvarkey: ['local', 'write'],
    getvar: ['local', 'read'],
    getvarkey: ['local', 'read'],
    hasvar: ['local', 'read'],
    incvar: ['local', 'read'],
    decvar: ['local', 'read'],
    setglobalvar: ['global', 'write'],
    addglobalvar: ['global', 'write'],
    setglobalvarkey: ['global', 'write'],
    getglobalvar: ['global', 'read'],
    getglobalvarkey: ['global', 'read'],
    hasglobalvar: ['global', 'read'],
    incglobalvar: ['global', 'read'],
    decglobalvar: ['global', 'read'],
};

// {{.x = 1}} {{.x += 1}} {{.x -= 1}} only store; every other shorthand puts the value in the text or a test
const SHORT_WRITES = ['=', '+=', '-='];
// in the run: inc/dec print the new value, has answers a test
const READ_OPS = ['get', 'has', 'inc', 'dec'];
const WRITE_OPS = ['set', 'add'];

const keyOf = (scope, name) => `${scope}:${name}`;

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The variable named by the first argument: `{ name }`, or `{ pattern }` when macros build part of it
 * (`ch{{getvar::chapter}}` → /^ch.*$/). Null when nothing of the name is fixed.
 */
function firstArg(node, text) {
    const args = node.children?.macroBody?.[0]?.children?.arguments?.[0];
    const arg = args?.children?.argument?.[0];
    if (!arg) return null;
    const nested = [];
    let from = Infinity;
    let to = -1;
    const visit = (n, inMacro) => {
        for (const list of Object.values(n.children ?? {})) {
            for (const c of list) {
                if (c.children) {
                    if (c.name === 'macro' && !inMacro) {
                        const r = nodeRange(c);
                        if (r) nested.push(r);
                    }
                    visit(c, inMacro || c.name === 'macro');
                } else if (Number.isInteger(c.startOffset)) {
                    from = Math.min(from, c.startOffset);
                    to = Math.max(to, c.endOffset);
                }
            }
        }
    };
    visit(arg, false);
    if (to < 0) return null;
    const double = args.children.separator?.[0]?.image === '::';
    if (!nested.length) {
        const s = text.slice(from, to + 1).trim();
        // {{getvar name}}: one argument for everything, the name is its first word
        return { name: double ? s : s.split(/\s+/)[0] };
    }
    if (!double) return null;
    const pieces = [];
    let cur = from;
    for (const r of nested.sort((a, b) => a.start - b.start)) {
        pieces.push(text.slice(cur, r.start));
        cur = r.end + 1;
    }
    pieces.push(text.slice(cur, to + 1));
    pieces[0] = pieces[0].trimStart();
    pieces[pieces.length - 1] = pieces.at(-1).trimEnd();
    if (!pieces.join('').trim()) return null;
    return { pattern: new RegExp(`^${pieces.map(escapeRe).join('.*')}$`, 's') };
}

/**
 * Every variable a text names as written, read straight from the macro syntax without running it,
 * so prompts that are off and {{if}} branches that were not taken count too.
 */
export function scanText(text) {
    const out = [];
    let cst = null;
    try {
        cst = parser.parseDocument(text)?.cst;
    } catch {
        return out;
    }
    walkNodes(cst, (node) => {
        if (node.name !== 'macro') return;
        const range = nodeRange(node);
        if (!range) return;
        const expr = node.children?.variableExpr?.[0];
        if (expr) {
            const name = expr.children?.['Var.identifier']?.[0]?.image;
            if (!name) return;
            const local = (expr.children['Var.scope'] || []).some(x => x.tokenType?.name === 'Var.LocalPrefix');
            const op = expr.children.variableOperator?.[0]?.children?.['Var.operator']?.[0]?.image ?? '';
            out.push({ scope: local ? 'local' : 'global', name, write: SHORT_WRITES.includes(op), ...range });
            return;
        }
        const info = cstWalker.extractMacroInfo(node);
        if (!info || info.isClosing) return;
        const key = String(registry.getPrimaryMacro(info.name)?.name ?? info.name).toLowerCase();
        if (key === 'if') {
            // {{if .x}} / {{if !$x}} read the variable
            const m = text.slice(range.start, range.end + 1).match(/^\{\{\s*if\s*:{0,2}\s*!?\s*([.$])([^\s{}:]+)\s*\}\}$/i);
            if (m) out.push({ scope: m[1] === '.' ? 'local' : 'global', name: m[2], write: false, ...range });
            return;
        }
        const use = MACRO_USE[key];
        if (!use) return;
        const target = firstArg(node, text);
        const write = use[1] === 'write';
        // a built name is kept for reads only; the run tells which variable a built write touched
        if (target?.name || (target?.pattern && !write)) out.push({ scope: use[0], ...target, write, ...range });
    });
    return out;
}

/**
 * Variables the preset writes but never reads, each with the places that write it, in card order.
 * Reads count wherever they are in the preset, before or after the write (a value kept for the next turn
 * is read at the top on that turn). Places: { card, doc, start } for a shown text, { card, ev } for a
 * write only the run found (a built name), { card, start } in a prompt that is off.
 */
export function unusedVars(result) {
    const read = new Set();
    const patterns = [];
    const noteRead = (x) => {
        if (x.pattern) patterns.push(x);
        else read.add(keyOf(x.scope, x.name));
    };
    const writes = new Map();
    const put = (scope, name, place) => {
        const key = keyOf(scope, name);
        if (!writes.has(key)) writes.set(key, { scope, name, places: [] });
        writes.get(key).places.push(place);
    };

    // what the run touched, names built by macros included
    for (const ev of result.events) {
        for (const o of ev.ops) if (READ_OPS.includes(o.op)) read.add(keyOf(o.scope, o.name));
    }
    // other texts of the run (formats, second passes) are read for names only
    const shown = new Set(result.cards.flatMap(c => c.docs));
    for (const doc of result.docs) {
        if (shown.has(doc)) continue;
        for (const x of scanText(doc.text ?? doc.input ?? '')) if (!x.write) noteRead(x);
    }

    let n = 0;
    for (const card of result.cards) {
        const texts = card.docs.length ? card.docs.map(doc => ({ doc, text: doc.text ?? doc.input ?? '' })) : [{ doc: null, text: card.content }];
        for (const { doc, text } of texts) {
            const found = scanText(text);
            const at = new Set();
            for (const x of found) {
                if (!x.write) {
                    noteRead(x);
                    continue;
                }
                at.add(x.start);
                put(x.scope, x.name, { card, doc, start: x.start, n: n++ });
            }
            if (!doc) continue;
            // writes whose name only the run knows, like {{setvar::{{char}}_mood::…}}
            for (const ev of doc.events) {
                if (ev.start != null && at.has(ev.start)) continue;
                for (const o of ev.ops) {
                    if (!WRITE_OPS.includes(o.op)) continue;
                    if (found.some(x => x.write && x.name === o.name && x.scope === o.scope)) continue;
                    put(o.scope, o.name, { card, doc, start: ev.synthetic ? null : ev.start, ev, n: n++ });
                }
            }
        }
    }

    return [...writes.entries()]
        .filter(([key, v]) => !read.has(key) && !patterns.some(p => p.scope === v.scope && p.pattern.test(v.name)))
        .map(([, v]) => {
            // the same macro found twice (once by syntax, once by the run) is one place
            const seen = new Set();
            v.places = v.places.filter((p) => {
                const id = `${p.card.id}|${p.doc?.id ?? ''}|${p.start ?? p.ev?.n}`;
                if (seen.has(id)) return false;
                seen.add(id);
                return true;
            });
            return v;
        })
        .sort((a, b) => a.places[0].n - b.places[0].n);
}
