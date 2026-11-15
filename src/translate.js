import { saveSettingsDebounced } from '../../../../../script.js';
import { extension_settings } from '../../../../extensions.js';
import { openai_settings, openai_setting_names } from '../../../../openai.js';

// Translations stay in this browser only (user's choice), keyed by the original comment text.
export const CACHE_KEY = 'macrotrace-translations';
const COMMENT_HEAD = /^\{\{\s*(?:\/\/|comment\b)(?:\s*::)?/i;

function loadCache() {
    try {
        return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}') ?? {};
    } catch {
        return {};
    }
}

function saveCache(cache) {
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
    } catch {
        // storage blocked or full: translations just are not kept
    }
}

/** Text ranges of `{{// …}}` and `{{//}}…{{///}}` comments in a doc's source. */
export function findComments(doc) {
    const text = doc.text ?? '';
    const out = [];
    for (const ev of doc.events) {
        const name = (ev.name || '').toLowerCase();
        if ((name !== '//' && name !== 'comment') || ev.start == null || ev.synthetic) continue;
        const blockEnd = doc.blockEnd?.get(ev.start);
        let from;
        let to;
        if (blockEnd != null) {
            from = ev.end + 1;
            to = text.lastIndexOf('{{', blockEnd);
        } else {
            const raw = text.slice(ev.start, ev.end + 1);
            from = ev.start + (raw.match(COMMENT_HEAD)?.[0].length ?? 2);
            to = ev.end - 1;
        }
        let body = text.slice(from, to);
        from += body.length - body.trimStart().length;
        body = body.trimStart();
        to -= body.length - body.trimEnd().length;
        body = body.trimEnd();
        // comments holding macros would need the marks inside them; leave those as they are
        if (!body || body.includes('{{')) continue;
        out.push({ from, to, text: body });
    }
    return out;
}

export function profiles() {
    try {
        return SillyTavern.getContext().ConnectionManagerRequestService.getSupportedProfiles();
    } catch {
        return [];
    }
}

export function pickedProfile() {
    const list = profiles();
    const saved = extension_settings.macroTrace?.profile;
    return list.find(p => p.id === saved)?.id ?? list[0]?.id ?? null;
}

export function rememberProfile(id) {
    extension_settings.macroTrace ??= {};
    extension_settings.macroTrace.profile = id;
    saveSettingsDebounced();
}

function parseArray(text) {
    const match = String(text ?? '').match(/\[[\s\S]*\]/);
    try {
        const arr = match ? JSON.parse(match[0]) : null;
        return Array.isArray(arr) ? arr : null;
    } catch {
        return null;
    }
}

const TAG = /⟦(\/?)(\d+)⟧/g;
// a result longer than this, or over several lines, is translated on its own
const INLINE_MAX = 200;
const UNIT_MAX = 1500;
const BATCH_MAX = 3000;

/** Top-level macro results that landed inside this part of the output, in order. */
export function resultSpans(p) {
    if (!p.doc) return [];
    const start = p.offset;
    const end = p.offset + p.text.length;
    const out = [];
    let cur = start;
    const spans = p.doc.events
        .filter(ev => ev.outStart != null && ev.n != null && ev.outEnd > ev.outStart && ev.outStart >= start && ev.outEnd <= end)
        .sort((a, b) => a.outStart - b.outStart || a.outEnd - b.outEnd);
    for (const ev of spans) {
        if (ev.outStart < cur) continue;
        out.push(ev);
        cur = ev.outEnd;
    }
    return out;
}

/** Mostly Korean already, or nothing to read: not sent. */
function worthTranslating(body) {
    const letters = body.replace(TAG, '').match(/\p{L}/gu) ?? [];
    const hangul = letters.filter(c => /[ㄱ-ㆎ가-힣]/.test(c)).length;
    return letters.length > 0 && hangul * 2 < letters.length;
}

/** Paragraphs (cut at blank lines); a long one is cut further at line ends. */
function splitText(text) {
    const out = [];
    for (const piece of text.split(/(\n\s*\n)/)) {
        if (piece.length <= UNIT_MAX) {
            out.push(piece);
            continue;
        }
        let cur = '';
        for (const line of piece.split(/(?<=\n)/)) {
            if (cur && cur.length + line.length > UNIT_MAX) {
                out.push(cur);
                cur = '';
            }
            cur += line;
        }
        out.push(cur);
    }
    return out.filter(Boolean);
}

function plainUnit(piece) {
    const body = piece.trim();
    const at = piece.indexOf(body);
    return { lead: piece.slice(0, at), body, trail: piece.slice(at + body.length), marks: [], send: worthTranslating(body) };
}

/**
 * One output part as pieces to translate. A macro result stays inside its own pair of markers,
 * `⟦1⟧Soap⟦/1⟧`, so it is translated with the sentence around it and still found afterwards. A long
 * or many-line result leaves only `⟦1⟧` in the sentence and is translated apart (`mark.units`).
 * Markers are numbered per piece; `marks` holds what each stands for. Null when the text itself
 * has such a marker.
 */
export function partUnits(p) {
    const end = p.offset + p.text.length;
    const source = p.doc ? p.doc.output.slice(p.offset, end) : p.text;
    if (source.includes('⟦')) return null;
    const spans = resultSpans(p).map((ev) => {
        const text = p.doc.output.slice(ev.outStart, ev.outEnd);
        const inline = !text.includes('\n') && text.length <= INLINE_MAX;
        return { ev, text, inline, units: inline ? null : splitText(text).map(plainUnit) };
    });
    let text = '';
    let cur = p.offset;
    spans.forEach((m, i) => {
        text += p.doc.output.slice(cur, m.ev.outStart) + (m.inline ? `⟦${i + 1}⟧${m.text}⟦/${i + 1}⟧` : `⟦${i + 1}⟧`);
        cur = m.ev.outEnd;
    });
    text += p.doc ? p.doc.output.slice(cur, end) : p.text;

    return splitText(text).map((piece) => {
        const unit = plainUnit(piece);
        const local = new Map();
        unit.body = unit.body.replace(TAG, (_, close, n) => {
            if (!local.has(n)) local.set(n, unit.marks.push(spans[n - 1]));
            return `⟦${close}${local.get(n)}⟧`;
        });
        unit.send = worthTranslating(unit.body);
        return unit;
    });
}

/** Every text of these pieces that should be sent, the long results' own pieces included. */
export function sendTexts(units) {
    return units.flatMap(u => [u, ...u.marks.flatMap(m => m.units ?? [])]).filter(u => u.send).map(u => u.body);
}

/**
 * Cuts marked text into plain runs and results: [{ text }, { ev, text }, …]. Null unless every
 * marker of the piece is there exactly once, pairs closed in order and not empty.
 */
function parseMarked(text, marks, tr) {
    const out = [];
    const seen = new Set();
    let open = null;
    let cur = 0;
    for (const m of text.matchAll(TAG)) {
        const n = Number(m[2]);
        const mark = marks[n - 1];
        if (!mark) return null;
        if (m[1]) {
            if (open !== n) return null;
            const inner = text.slice(cur, m.index);
            if (!inner.trim()) return null;
            out.push({ ev: mark.ev, text: inner });
            open = null;
        } else {
            if (open !== null || seen.has(n)) return null;
            seen.add(n);
            out.push({ text: text.slice(cur, m.index) });
            if (mark.inline) open = n;
            else out.push({ ev: mark.ev, text: mark.units.map(u => u.lead + plainText(u, tr) + u.trail).join('') });
        }
        cur = m.index + m[0].length;
    }
    if (open !== null || seen.size !== marks.length) return null;
    out.push({ text: text.slice(cur) });
    return out;
}

function plainText(unit, tr) {
    const got = unit.send ? tr?.get(unit.body) : null;
    return typeof got === 'string' && got.trim() && !got.includes('⟦') ? got : unit.body;
}

/** A piece as plain runs and results, translated when `tr` has it with its markers intact. */
export function unitParts(unit, tr) {
    const got = unit.send ? tr?.get(unit.body) : null;
    const translated = typeof got === 'string' && got.trim() ? parseMarked(got, unit.marks, tr) : null;
    return translated ?? parseMarked(unit.body, unit.marks, tr);
}

// Requests still out, text → promise of { text: translation } for its batch. Module-level, so a
// popup opened again while an older one's request runs waits for it instead of sending it twice.
const pending = new Map();

/** Korean for each text; only texts not translated before are sent, a few thousand letters per request. */
export async function translateTexts(texts, profileId) {
    const cache = loadCache();
    const unique = [...new Set(texts)].filter(t => !Object.hasOwn(cache, t));
    const waits = new Set(unique.filter(t => pending.has(t)).map(t => pending.get(t)));
    const todo = unique.filter(t => !pending.has(t));
    const batches = [];
    let size = 0;
    for (const t of todo) {
        if (!batches.length || size + t.length > BATCH_MAX) {
            batches.push([]);
            size = 0;
        }
        batches.at(-1).push(t);
        size += t.length;
    }
    // one after another, as before; a failed batch stops the ones after it
    let prev = Promise.resolve();
    for (const batch of batches) {
        const run = prev.then(() => sendBatch(batch, profileId));
        batch.forEach(t => pending.set(t, run));
        run.catch(() => {}).finally(() => batch.forEach((t) => {
            if (pending.get(t) === run) pending.delete(t);
        }));
        waits.add(run);
        prev = run;
    }
    const done = await Promise.all(waits);
    // `done` too, in case this browser blocks storage
    const all = Object.assign(loadCache(), cache, ...done);
    return new Map(texts.map(t => [t, all[t]]));
}

// Fallback when the profile has no preset: without one ST sends no max_tokens of its own
const FALLBACK_MAX_TOKENS = 16384;

/** Max response tokens of the connection profile's preset, so translation follows what the user set there. */
function profileMaxTokens(profileId) {
    try {
        const profile = SillyTavern.getContext().ConnectionManagerRequestService.getProfile(profileId);
        const max = Number(openai_settings?.[openai_setting_names?.[profile?.preset]]?.openai_max_tokens);
        return max > 0 ? max : FALLBACK_MAX_TOKENS;
    } catch {
        return FALLBACK_MAX_TOKENS;
    }
}

async function sendBatch(batch, profileId) {
    const prompt = [
        'Translate each string in the JSON array into natural Korean.',
        'Keep anything written inside {{ }} exactly as it is.',
        'Keep the markers ⟦1⟧ and ⟦/1⟧ exactly as they are, each one once. Text between ⟦1⟧ and ⟦/1⟧ is translated too and stays between them.',
        'Keep the line breaks.',
        'Reply with only a JSON array of the translations, in the same order.',
        '',
        JSON.stringify(batch),
    ].join('\n');
    const service = SillyTavern.getContext().ConnectionManagerRequestService;
    const res = await service.sendRequest(profileId, [{ role: 'user', content: prompt }], profileMaxTokens(profileId));
    const arr = parseArray(typeof res === 'string' ? res : res?.content);
    if (!arr || arr.length !== batch.length) throw new Error('번역 결과를 읽지 못했습니다.');
    const got = Object.fromEntries(batch.map((t, i) => [t, String(arr[i])]));
    // kept per request, so a later failure does not throw away what is done; read again
    // right before writing so another popup's translations saved meanwhile are not lost
    saveCache({ ...loadCache(), ...got });
    return got;
}
