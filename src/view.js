import { callGenericPopup, POPUP_TYPE } from '../../../../popup.js';
import { oai_settings, openai_settings, openai_setting_names } from '../../../../openai.js';
import { simulate } from './simulate.js';
import { applyPalette, themePalette } from './theme.js';
import { findComments, partUnits, pickedProfile, profiles, rememberProfile, resultSpans, sendTexts, translateTexts, unitParts } from './translate.js';
import { clearMarks, markText, searchRow } from './find.js';
import { scanText, unusedVars } from './unused.js';

export const FOLD_KEY = 'macrotrace-path-folded';
const narrow = () => window.matchMedia('(max-width: 800px)').matches;

function readFolded() {
    try {
        return localStorage.getItem(FOLD_KEY) === '1';
    } catch {
        return false;
    }
}

function writeFolded(on) {
    try {
        localStorage.setItem(FOLD_KEY, on ? '1' : '0');
    } catch {
        // per-browser convenience only
    }
}

/** Phone layout shows one column at a time. */
function showTab(root, tab) {
    root.dataset.tab = tab;
    root.querySelectorAll('.mt-tab').forEach(b => b.classList.toggle('mt-on', b.dataset.tab === tab));
}

function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function el(html) {
    const t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
}

/** Single line for chips: newlines and runs of spaces become one space. */
function oneLine(s, max) {
    return short(String(s ?? '').replace(/\s+/g, ' ').trim(), max);
}

function short(s, max = 80) {
    s = String(s ?? '');
    return s.length > max ? s.slice(0, max) + '…' : s;
}

function presetNames() {
    return Object.entries(openai_setting_names ?? {})
        .sort((a, b) => a[1] - b[1])
        .map(([name]) => name);
}

function loadPreset(name) {
    const preset = openai_settings?.[openai_setting_names?.[name]];
    return preset ? structuredClone(preset) : null;
}

function valueText(v) {
    if (v === undefined) return '없음';
    if (v === '') return '빈칸';
    return short(typeof v === 'object' ? JSON.stringify(v) : v, 40);
}

const WRITES = ['set', 'add', 'inc', 'dec', 'del'];
const isWrite = ev => ev.ops.some(o => WRITES.includes(o.op));
/** A macro that read a variable without writing one. */
const isRead = ev => ev.from !== undefined && !isWrite(ev);

function varLabel(v) {
    return `${v?.scope === 'global' ? '전역 변수' : '채팅 변수'} ${v?.name ?? ''}`;
}

/**
 * Every macro a value passed through, starting with the read itself:
 * read → the write it came from → reads inside that write → their writes …,
 * ending at the first write or at a variable that was already there.
 */
function valueChain(start) {
    const out = [];
    const seen = new Set();
    const nestedReads = w => w.doc.events.filter(r => r !== w && r.start != null && w.start != null && r.start >= w.start && r.end <= (w.scopeEnd ?? w.end) && isRead(r));
    const read = (r) => {
        if (seen.has(r)) return;
        seen.add(r);
        out.push(r);
        if (r.from) write(r.from);
        else out.push({ root: r.readVar });
        // {{getvar::{{getvar::chapter}}}}: the inner read picked which variable was read
        nestedReads(r).forEach(read);
    };
    const write = (w) => {
        if (seen.has(w)) return;
        seen.add(w);
        out.push(w);
        nestedReads(w).forEach(read);
        if (w.prevWrite) write(w.prevWrite);
        else if (w.prevVar) out.push({ root: w.prevVar });
    };
    read(start);
    return out;
}

/** `mood: 없음 → 평온` for every variable the macro changed. */
function writeTitle(ev) {
    return ev.ops
        .filter(o => WRITES.includes(o.op))
        .map(o => `${o.scope === 'global' ? '$' : ''}${o.name}: ${valueText(o.existed ? o.before : undefined)} → ${valueText(o.op === 'del' ? undefined : o.after)}`)
        .join('\n');
}

/** Parts of {{if}}-like blocks that were never run. */
function skippedRanges(doc) {
    const out = [];
    for (const b of doc.lazyBlocks ?? []) {
        const ran = (doc.ran ?? []).filter(r => r.from >= b.from && r.to <= b.to).sort((x, y) => x.from - y.from);
        let cur = b.from;
        for (const r of ran) {
            if (r.from > cur) out.push({ from: cur, to: r.from - 1 });
            cur = Math.max(cur, r.to + 1);
        }
        if (cur <= b.to) out.push({ from: cur, to: b.to });
    }
    return out;
}

/** Source text with every macro marked; `tr` swaps comment text for its translation. */
function renderSource(doc, titleFor, tr) {
    const text = doc.text ?? doc.input ?? '';
    const skipped = skippedRanges(doc);
    const swaps = tr ? findComments(doc).filter(c => tr.get(c.text)) : [];
    const byStart = new Map();
    for (const ev of doc.events) {
        if (ev.start != null && !ev.synthetic && !byStart.has(ev.start)) byStart.set(ev.start, ev);
    }
    const shade = (from, to) => {
        let html = '';
        let cur = from;
        for (const s of skipped) {
            const a = Math.max(s.from, cur);
            const b = Math.min(s.to + 1, to);
            if (a >= b) continue;
            html += esc(text.slice(cur, a)) + `<span class="mt-src-off">${esc(text.slice(a, b))}</span>`;
            cur = b;
        }
        return html + esc(text.slice(cur, to));
    };
    const plain = (from, to) => {
        let html = '';
        let cur = from;
        for (const c of swaps) {
            if (c.from < cur || c.to > to) continue;
            html += shade(cur, c.from) + `<span class="mt-tr" title="${esc(c.text)}">${esc(tr.get(c.text))}</span>`;
            cur = c.to;
        }
        return html + shade(cur, to);
    };
    // {{x}}…{{/x}} gets one wrapper from the opening tag to the closing one, so it can be marked as a whole
    const blocks = [...byStart.values()].filter(ev => ev.scopeEnd != null).map(ev => ({ start: ev.start, end: ev.scopeEnd, block: ev }));
    const blockStarts = new Set(blocks.map(b => b.start));
    const nodes = [...(doc.nodes ?? []), ...blocks].sort((a, b) => a.start - b.start || b.end - a.end);
    const walk = (from, to, list) => {
        let html = '';
        let cur = from;
        let i = 0;
        while (i < list.length) {
            const node = list[i];
            const inner = [];
            let j = i + 1;
            while (j < list.length && list[j].start <= node.end) inner.push(list[j++]);
            html += plain(cur, node.start);
            if (!node.block && blockStarts.has(node.start)) {
                // the opening tag inside its block wrapper
                html += `<span class="mt-src-hit">${walk(node.start, node.end + 1, inner)}</span>`;
                cur = node.end + 1;
                i = j;
                continue;
            }
            const ev = node.block ?? byStart.get(node.start);
            const cls = node.block
                ? 'mt-src-block'
                : ev?.n != null
                    ? `mt-src-hit${isRead(ev) ? ' mt-src-read' : ''}`
                    : (ev ? 'mt-src-hit mt-unknown' : (node.syntax ? 'mt-src-syntax' : 'mt-src-skip'));
            const title = ev ? titleFor(ev) : '';
            const attrs = ` data-at="${node.start}"${ev?.n != null ? ` data-ev="${ev.n}"` : ''}${title ? ` title="${esc(title)}"` : ''}`;
            html += `<span class="${cls}"${attrs}>${walk(node.start, node.end + 1, inner)}</span>`;
            cur = node.end + 1;
            i = j;
        }
        return html + plain(cur, to);
    };
    return walk(0, text.length, nodes);
}

/** A prompt that is off, as typed; only the variables it writes get a place to jump to. */
function offSource(text) {
    let html = '';
    let cur = 0;
    for (const x of scanText(text).filter(v => v.write).sort((a, b) => a.start - b.start)) {
        if (x.start < cur) continue;
        html += esc(text.slice(cur, x.start)) + `<span data-at="${x.start}">${esc(text.slice(x.start, x.end + 1))}</span>`;
        cur = x.end + 1;
    }
    return html + esc(text.slice(cur));
}

/** Variables the preset writes and never reads, each with the cards that write it. */
function showUnused(root) {
    const state = root.mtState;
    const list = state.unused ?? [];
    const open = state.unusedOpen && list.length > 0;
    const chip = root.querySelector('.mt-unused');
    const box = root.querySelector('.mt-unused-list');
    chip.hidden = !list.length;
    chip.querySelector('.mt-unused-n').textContent = String(list.length);
    chip.classList.toggle('mt-on', open);
    box.hidden = !open;
    box.replaceChildren(...list.map((v, i) => el(`
        <div class="mt-unused-var">
            <div class="mt-unused-name">${esc(v.name)}<span class="mt-unused-scope">${v.scope === 'global' ? '전역 변수' : '채팅 변수'}</span></div>
            ${v.places.map((p, j) => `
            <div class="mt-unused-at${p.card.enabled ? '' : ' mt-off'}" data-i="${i}" data-j="${j}">
                <span class="mt-n">${p.card.n}</span><span>${esc(p.card.name)}</span>
            </div>`).join('')}
        </div>`)));
}

function renderCards(result, titleFor, tr, closed) {
    const box = el('<div class="mt-cards"></div>');
    for (const card of result.cards) {
        const names = [...new Set(card.docs.flatMap(d => d.events).filter(ev => ev.name && !ev.synthetic).map(ev => ev.name))].slice(0, 6);
        const body = card.docs.length
            ? card.docs.map(doc => {
                const cap = doc.source?.key === `prompt.${card.id}` ? '' : `<div class="mt-cap">${esc(doc.source?.label ?? '')}</div>`;
                return `${cap}<div class="mt-src" data-doc="${doc.id}">${renderSource(doc, titleFor, tr)}</div>`;
            }).join('')
            : (card.content ? `<div class="mt-src">${offSource(card.content)}</div>` : '');
        box.append(el(`
            <div class="mt-card${card.enabled ? '' : ' mt-off'}${body && closed.has(card.id) ? ' mt-closed' : ''}" data-card="${esc(card.id)}">
                <div class="mt-card-head${body ? ' mt-foldable' : ''}">
                    <span class="mt-n">${card.n}</span>
                    <span class="mt-card-name">${esc(card.name)}</span>
                    ${names.map(n => `<span class="mt-chip">${esc(n)}</span>`).join('')}
                    ${body ? '<span class="mt-card-zoom fa-solid fa-expand" title="크게 보기"></span><span class="mt-card-fold fa-solid fa-chevron-up"></span>' : ''}
                </div>
                ${body ? `<div class="mt-card-body">${body}</div>` : ''}
            </div>`));
    }
    return box;
}

/** Output text of one part with marks where top-level macro results landed; `tr` shows it translated. */
function renderPartText(p, titleOf, tr) {
    if (!p.doc && !tr) return esc(p.text);
    const mark = (ev, text = p.doc.output.slice(ev.outStart, ev.outEnd)) => {
        const title = titleOf(ev);
        const attrs = `data-ev="${ev.n}"${title ? ` title="${esc(title)}"` : ''}`;
        // one mark per line, newlines outside, so blank lines don't get an empty box
        return text.split(/(\n)/)
            .map(piece => (piece === '\n' ? piece : piece ? `<mark class="mt-hit" ${attrs}>${esc(piece)}</mark>` : ''))
            .join('');
    };
    const units = tr ? partUnits(p) : null;
    if (units) {
        return units.map(u => esc(u.lead) + unitParts(u, tr)
            .map(piece => (piece.ev ? mark(piece.ev, piece.text) : esc(piece.text)))
            .join('') + esc(u.trail)).join('');
    }
    if (!p.doc) return esc(p.text);
    let html = '';
    let cur = p.offset;
    for (const ev of resultSpans(p)) {
        html += esc(p.doc.output.slice(cur, ev.outStart)) + mark(ev);
        cur = ev.outEnd;
    }
    html += esc(p.doc.output.slice(cur, p.offset + p.text.length));
    return html;
}

/** The texts of one preview message that go out for translation. */
function messageTexts(m) {
    return m.kind === 'wi' ? [] : [...new Set(m.parts.flatMap(p => sendTexts(partUnits(p) ?? [])))];
}

function renderPrompt(result, titleOf, tr, closed, retrying) {
    const box = el('<div class="mt-msgs"></div>');
    result.messages.forEach((m, i) => {
        const body = m.kind !== 'wi';
        // in the translated view, a message with something sent can be translated again
        const again = tr && messageTexts(m).length
            ? `<span class="mt-msg-again fa-solid fa-rotate${retrying.has(i) ? ' mt-busy' : ''}" title="다시 번역"></span>`
            : '';
        box.append(el(`
            <div class="mt-msg mt-role-${esc(m.role)}${body ? '' : ' mt-wi'}${body && closed.has(i) ? ' mt-closed' : ''}" data-i="${i}"${m.card ? ` data-card="${esc(m.card)}"` : ''}>
                <div class="mt-msg-head${body ? ' mt-foldable' : ''}">
                    <span class="mt-role">${esc(m.role)}</span>
                    ${m.label ? `<span class="mt-label">${esc(m.label)}</span>` : ''}
                    ${m.name ? `<span class="mt-name">${esc(m.name)}</span>` : ''}
                    ${again}
                    ${body ? '<span class="mt-card-fold fa-solid fa-chevron-up"></span>' : ''}
                </div>
                ${body ? `<div class="mt-text">${m.parts.map(p => renderPartText(p, titleOf, tr)).join('')}</div>` : ''}
            </div>`));
    });
    return box;
}

function flash(hit, behavior = 'smooth') {
    hit.scrollIntoView({ block: 'center', behavior });
    hit.classList.remove('mt-flash');
    void hit.offsetWidth;
    hit.classList.add('mt-flash');
}

function render(root, name) {
    const state = root.mtState;
    const left = root.querySelector('.mt-cards-box');
    const right = root.querySelector('.mt-prompt');
    const path = root.querySelector('.mt-path');
    left.replaceChildren();
    right.replaceChildren();
    path.replaceChildren();
    path.hidden = true;
    state.result = null;
    state.unused = [];
    showUnused(root);

    const preset = loadPreset(name);
    if (!preset) {
        right.append(el('<div class="mt-dim">프리셋을 찾을 수 없습니다.</div>'));
        return;
    }
    let result;
    try {
        result = simulate(preset);
    } catch (error) {
        console.error('[MacroTrace]', error);
        right.append(el(`<div class="mt-failed">${esc(error?.message || error)}</div>`));
        return;
    }
    state.result = result;

    const cardOf = id => result.cards.find(c => c.id === id) ?? null;
    // a value read from a variable belongs to the macro that wrote it
    const origin = ev => ev.from ?? ev;
    const titleOf = (ev) => {
        const card = cardOf(result.docCard.get(origin(ev).doc));
        return card ? `#${card.n} ${card.name}` : '';
    };

    const titleFor = (ev) => {
        if (isWrite(ev)) return writeTitle(ev);
        if (isRead(ev)) return ev.from ? titleOf(ev) : varLabel(ev.readVar);
        return '';
    };

    // listeners go on this render's own elements; `left` itself lives across renders
    const cardsBox = renderCards(result, titleFor, state.tr, state.closed);
    left.append(cardsBox);
    const msgs = renderPrompt(result, titleOf, state.view === 'tr' ? state.trOut : null, state.closedMsgs, state.retrying);
    right.append(msgs);

    const byN = n => result.events.find(x => x.n === Number(n)) ?? null;
    const cardEl = id => (id ? cardsBox.querySelector(`.mt-card[data-card="${CSS.escape(id)}"]`) : null);
    const macroEl = ev => cardEl(result.docCard.get(ev.doc))?.querySelector(`[data-ev="${ev.n}"]`) ?? null;
    // what was clicked and where it led stay marked until the next click
    const pick = (...els) => {
        root.querySelectorAll('.mt-picked').forEach(x => x.classList.remove('mt-picked'));
        els.forEach(x => x?.classList.add('mt-picked'));
    };
    const go = (target) => {
        if (!target) return;
        const card = target.closest('.mt-card');
        if (card?.classList.contains('mt-closed')) {
            card.classList.remove('mt-closed');
            state.closed.delete(card.dataset.card);
        }
        if (narrow() && root.dataset.tab !== 'cards') {
            // the column was hidden until now, so a smooth scroll would not start; jump instead
            showTab(root, 'cards');
            flash(target, 'auto');
            return;
        }
        flash(target);
    };
    // The path stays as built from the clicked value; clicking its steps only moves the current one.
    let trail = null;
    const showPath = (from, chain) => {
        path.replaceChildren();
        path.hidden = !chain.length;
        if (!chain.length) return;
        path.classList.toggle('mt-folded', readFolded());
        const last = chain.length - 1;
        // folded: value ← first step ⋯ +n ← last step
        const mid = i => (i > 0 && i < last ? ' mt-path-mid' : '');
        // the steps scroll inside this box; the fold button stays outside it, top right
        const chips = el('<div class="mt-path-chips"></div>');
        path.append(chips);
        chips.append(el(`<span class="mt-path-from">${esc(oneLine(from, 30))}</span>`));
        chain.forEach((step, i) => {
            if (i === last && last > 1) {
                const more = el(`<span class="mt-path-more">⋯ +${last - 1}</span>`);
                more.addEventListener('click', () => {
                    path.classList.remove('mt-folded');
                    writeFolded(false);
                });
                chips.append(more);
            }
            chips.append(el(`<i class="fa-solid fa-arrow-left-long mt-path-arrow${mid(i)}"></i>`));
            if (step.root) {
                chips.append(el(`<span class="mt-path-root${mid(i)}">${esc(varLabel(step.root))}</span>`));
                return;
            }
            const card = cardOf(result.docCard.get(step.doc));
            const chip = el(`<span class="mt-path-step${mid(i)}" data-i="${i}">${card ? `<span class="mt-n">${card.n}</span>` : ''}<code>${esc(oneLine(step.raw, 40))}${step.scopeEnd != null ? '…' : ''}</code></span>`);
            chip.addEventListener('click', () => showStep(i));
            chips.append(chip);
        });
        if (last > 1) {
            const toggle = el('<span class="mt-path-toggle fa-solid fa-chevron-up"></span>');
            toggle.addEventListener('click', () => writeFolded(path.classList.toggle('mt-folded')));
            path.append(toggle);
        }
    };
    const showStep = (i) => {
        if (!trail) return;
        trail.cur = i;
        path.querySelectorAll('.mt-path-step').forEach(c => c.classList.toggle('mt-cur', Number(c.dataset.i) === i));
        // keep the current step in sight inside the path box
        const chip = path.querySelector('.mt-path-step.mt-cur');
        const box = path.querySelector('.mt-path-chips');
        if (chip && box) {
            const top = chip.offsetTop - box.offsetTop;
            if (top < box.scrollTop || top + chip.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top - box.clientHeight / 2;
        }
        cardsBox.querySelectorAll('.mt-now').forEach(x => x.classList.remove('mt-now'));
        const step = trail.steps[i];
        const target = step && !step.root ? macroEl(step) : null;
        target?.classList.add('mt-now');
        go(target);
    };
    /** A new path from a read value; its first step is the read itself. */
    const startPath = (clicked, ev, from) => {
        const steps = valueChain(ev);
        trail = { steps, cur: 0 };
        pick(...clicked, ...steps.filter(s => !s.root).map(macroEl));
        showPath(from, steps);
        showStep(0);
    };
    const clearPath = () => {
        trail = null;
        showPath('', []);
    };

    // a place in the unused-variable list: the write itself, or its card when it cannot be pointed at
    state.goPlace = (p) => {
        const card = cardEl(p.card.id);
        if (!card) return;
        const box = p.doc ? card.querySelector(`.mt-src[data-doc="${p.doc.id}"]`) : card.querySelector('.mt-src');
        const target = (p.start != null ? box?.querySelector(`[data-at="${p.start}"]`) : null) ?? (p.ev ? macroEl(p.ev) : null) ?? card;
        clearPath();
        pick(target);
        cardsBox.querySelectorAll('.mt-now').forEach(x => x.classList.remove('mt-now'));
        target.classList.add('mt-now');
        go(target);
    };
    try {
        state.unused = unusedVars(result);
    } catch (error) {
        console.error('[MacroTrace]', error);
    }
    showUnused(root);

    msgs.addEventListener('click', (e) => {
        // the request lives with the popup's other translation code
        const again = e.target.closest('.mt-msg-again');
        if (again) {
            if (!again.classList.contains('mt-busy')) root.dispatchEvent(new CustomEvent('mt-translate-again', { detail: Number(again.closest('.mt-msg').dataset.i) }));
            return;
        }
        // the head folds the message, like a card head on the left; the text jumps to the card
        const head = e.target.closest('.mt-msg-head.mt-foldable');
        if (head) {
            const msg = head.closest('.mt-msg');
            const i = Number(msg.dataset.i);
            if (msg.classList.toggle('mt-closed')) state.closedMsgs.add(i);
            else state.closedMsgs.delete(i);
            return;
        }
        const mark = e.target.closest('.mt-hit');
        const ev = mark ? byN(mark.dataset.ev) : null;
        // a result split over lines is several marks with the same number
        const pieces = mark ? [...mark.closest('.mt-msg').querySelectorAll(`.mt-hit[data-ev="${mark.dataset.ev}"]`)] : [];
        if (ev && isRead(ev)) {
            startPath(pieces, ev, pieces.map(m => m.innerText).join(' '));
            return;
        }
        clearPath();
        const macro = ev ? macroEl(ev) : null;
        if (macro) {
            pick(...pieces, macro);
            go(macro);
            return;
        }
        const card = cardEl(e.target.closest('.mt-msg')?.dataset.card);
        if (card) {
            pick(card);
            go(card);
        }
    });

    // In a card: a macro on the path moves to the step after it; another read starts its own path.
    cardsBox.addEventListener('click', (e) => {
        const span = e.target.closest('.mt-cards [data-ev]');
        const ev = span ? byN(span.dataset.ev) : null;
        if (!ev) return;
        const i = trail ? trail.steps.indexOf(ev) : -1;
        if (i >= 0) {
            const next = trail.steps.findIndex((s, k) => k > i && !s.root);
            showStep(next >= 0 ? next : i);
            return;
        }
        if (isRead(ev)) startPath([span], ev, ev.raw);
    });

    cardsBox.addEventListener('click', (e) => {
        const head = e.target.closest('.mt-card-head.mt-foldable');
        if (!head) return;
        const card = head.closest('.mt-card');
        if (e.target.closest('.mt-card-zoom')) {
            openZoom(root, card);
            return;
        }
        const closed = card.classList.toggle('mt-closed');
        if (closed) state.closed.add(card.dataset.card);
        else state.closed.delete(card.dataset.card);
    });

    // searches: left keeps only the cards that match, right marks the preview text
    const notChrome = n => !n.parentElement?.closest('.mt-chip, .mt-n, .mt-card-fold, .mt-card-zoom');
    state.findCards = (q) => {
        clearMarks(cardsBox);
        cardsBox.querySelectorAll('.mt-card').forEach(c => c.classList.remove('mt-find-out', 'mt-find-open'));
        if (!q) return [];
        const found = [];
        for (const card of cardsBox.querySelectorAll('.mt-card')) {
            const marks = markText(card, q, notChrome);
            if (!marks.length) {
                card.classList.add('mt-find-out');
                continue;
            }
            if (card.classList.contains('mt-closed')) card.classList.add('mt-find-open');
            found.push(...marks);
        }
        return found;
    };
    state.findPreview = (q) => {
        clearMarks(msgs);
        msgs.querySelectorAll('.mt-find-open').forEach(m => m.classList.remove('mt-find-open'));
        if (!q) return [];
        return [...msgs.querySelectorAll('.mt-text')].flatMap((t) => {
            const marks = markText(t, q);
            const msg = t.closest('.mt-msg');
            if (marks.length && msg.classList.contains('mt-closed')) msg.classList.add('mt-find-open');
            return marks;
        });
    };
    root.mtSearch?.cards.refresh(false);
    root.mtSearch?.preview.refresh(false);
}

/** The whole card source over the tool, without the height limit. */
function openZoom(root, card) {
    root.querySelector('.mt-zoom')?.remove();
    const body = card.querySelector('.mt-card-body')?.cloneNode(true);
    if (!body) return;
    body.className = 'mt-zoom-body';
    body.querySelectorAll('.mt-flash, .mt-now').forEach(x => x.classList.remove('mt-flash', 'mt-now'));
    clearMarks(body);
    const zoom = el(`
        <div class="mt-zoom">
            <div class="mt-zoom-head">
                ${card.querySelector('.mt-n')?.outerHTML ?? ''}
                <span class="mt-card-name">${esc(card.querySelector('.mt-card-name')?.textContent ?? '')}</span>
                ${searchBar()}
                <span class="mt-zoom-close fa-solid fa-xmark" title="닫기"></span>
            </div>
        </div>`);
    zoom.append(body);
    zoom.querySelector('.mt-zoom-close').addEventListener('click', () => zoom.remove());
    root.append(zoom);

    // its own word search; starts with whatever the left search holds
    const bar = zoom.querySelector('.mt-search');
    const search = searchRow(bar, () => (q) => {
        clearMarks(body);
        return q ? markText(body, q) : [];
    });
    const input = bar.querySelector('.mt-search-input');
    input.value = root.querySelector('.mt-col-cards .mt-search-input')?.value ?? '';
    search.refresh(true);
    input.focus();
}

function searchBar() {
    return `
        <div class="mt-search">
            <i class="fa-solid fa-magnifying-glass"></i>
            <input class="text_pole mt-search-input" type="search" placeholder="검색">
            <span class="mt-search-count"></span>
            <span class="mt-search-prev fa-solid fa-chevron-up"></span>
            <span class="mt-search-next fa-solid fa-chevron-down"></span>
        </div>`;
}

/** One plain reason for a request that left texts untranslated. */
function failReason(f) {
    if (f.error) return `요청 오류: ${f.error}`;
    if (!f.reply.trim()) return '빈 응답';
    if (f.form === 'none') return '응답 형식이 달라 읽지 못함';
    if (f.broken?.length && f.got + f.broken.length === f.sent) return '번역에서 ⟦n⟧ 표시가 빠지거나 깨짐';
    if (!f.ended) return '끝 표시(=== END ===)가 없음: 응답이 중간에 끊긴 것 같음';
    return '응답에서 일부 번호가 빠짐';
}

function failReport(fails) {
    return fails.map((f, i) => [
        `[${i + 1}] ${f.time} · ${f.profile}${f.model ? ` · ${f.model}` : ''} · 최대 응답 ${f.maxTokens}${f.retried ? ' · 못 받은 문단은 다음 요청으로 다시 보냄' : ''}`,
        `원인: ${failReason(f)}`,
        `보낸 문단 ${f.sent}개 (${f.letters}자) → 받은 문단 ${f.got}개`,
        ...(f.broken?.length && f.got + f.broken.length < f.sent ? [`⟦n⟧ 표시가 깨진 문단 ${f.broken.length}개`] : []),
        ...(f.reasoning ? [`생각 ${f.reasoning}자`] : []),
        ...(f.missing?.length ? ['', '못 받은 문단:', ...f.missing.map(t => `- ${t.replace(/\s+/g, ' ').slice(0, 80)}`)] : []),
        ...(f.reply != null ? ['', '받은 응답:', f.reply || '(없음)'] : []),
    ].join('\n')).join('\n\n────────\n\n');
}

/** Toast for texts that came back untranslated; clicking it opens what went wrong. */
function warnFails(fails, palette) {
    if (!fails.length) return;
    // a retried request's misses are counted in the request that sent them again
    const count = fails.filter(f => !f.retried).reduce((n, f) => n + f.sent - f.got, 0);
    toastr.warning('눌러서 원인 보기', `번역 못 한 문단 ${count}개`, {
        timeOut: 15000,
        onclick: () => {
            const box = el(`<div class="mt-root mt-report"><textarea class="text_pole" readonly></textarea></div>`);
            applyPalette(box, palette);
            box.querySelector('textarea').value = failReport(fails);
            callGenericPopup(box, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true });
            if (palette.darkBg) box.closest('.popup')?.classList.add('mt-light-popup');
        },
    });
}

export async function openTracePopup() {
    const names = presetNames();
    const current = oai_settings.preset_settings_openai;
    const profileList = profiles();
    const profileOptions = profileList.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    const root = el(`
        <div class="mt-root" data-tab="preview">
            <div class="mt-bar">
                <select class="text_pole mt-preset">
                    ${names.map(n => `<option value="${esc(n)}"${n === current ? ' selected' : ''}>${esc(n)}</option>`).join('')}
                </select>
                <div class="menu_button fa-solid fa-rotate-right mt-rerun" title="다시 계산"></div>
                ${profileList.length ? `<select class="text_pole mt-profile" title="번역에 쓸 연결 프로필">${profileOptions}</select>` : ''}
                ${profileList.length ? '<div class="menu_button fa-solid fa-language mt-translate" title="주석 번역"></div>' : ''}
            </div>
            <div class="mt-tabs">
                <div class="mt-tab" data-tab="cards">프롬프트</div>
                <div class="mt-tab mt-on" data-tab="preview">미리보기</div>
            </div>
            <div class="mt-body">
                <div class="mt-col mt-col-cards">
                    <h4>
                        <i class="fa-solid fa-table-cells-large"></i><span class="mt-h-label">프롬프트</span>
                        <span class="mt-h-tools">
                            <span class="mt-unused" hidden>안 쓰는 변수 <span class="mt-unused-n"></span></span>
                            <span class="mt-fold-all" data-fold="open">전체 열기</span>
                            <span class="mt-fold-all" data-fold="close">전체 접기</span>
                        </span>
                    </h4>
                    <div class="mt-stick">
                        ${searchBar()}
                        <div class="mt-unused-list" hidden></div>
                        <div class="mt-path" hidden></div>
                    </div>
                    <div class="mt-cards-box"></div>
                </div>
                <div class="mt-col mt-col-preview">
                    <div class="mt-stick">
                        <h4>
                            <i class="fa-solid fa-wand-magic-sparkles"></i><span class="mt-h-label">미리보기</span>
                            <span class="mt-h-tools">
                                <span class="mt-fold-all" data-fold="open">전체 열기</span>
                                <span class="mt-fold-all" data-fold="close">전체 접기</span>
                                ${profileList.length ? `
                                <span class="mt-view-tab mt-on" data-view="source">원문</span>
                                <span class="mt-view-tab" data-view="tr">번역</span>` : ''}
                            </span>
                        </h4>
                        ${searchBar()}
                    </div>
                    <div class="mt-prompt"></div>
                </div>
            </div>
        </div>`);
    const palette = themePalette();
    applyPalette(root, palette);
    root.mtState = { result: null, tr: null, trOut: null, view: 'source', closed: new Set(), closedMsgs: new Set(), retrying: new Set(), findCards: null, findPreview: null, unused: [], unusedOpen: false, goPlace: null };
    root.mtSearch = {
        cards: searchRow(root.querySelector('.mt-col-cards .mt-search'), () => root.mtState.findCards ?? (() => [])),
        preview: searchRow(root.querySelector('.mt-col-preview .mt-search'), () => root.mtState.findPreview ?? (() => [])),
    };
    const select = root.querySelector('.mt-preset');
    const trButton = root.querySelector('.mt-translate');
    const viewTabs = [...root.querySelectorAll('.mt-view-tab')];
    const showView = (view) => {
        root.mtState.view = view;
        viewTabs.forEach(t => t.classList.toggle('mt-on', t.dataset.view === view));
    };
    const rerun = () => render(root, select.value);
    select.addEventListener('change', () => {
        // a new preset has other comments; translate again when asked
        root.mtState.tr = null;
        root.mtState.trOut = null;
        // messages are kept by place, which means nothing in another preset
        root.mtState.closedMsgs.clear();
        root.mtState.retrying.clear();
        trButton?.classList.remove('mt-on');
        showView('source');
        rerun();
    });
    root.querySelector('.mt-rerun').addEventListener('click', rerun);
    // the list stays open while its places are visited; the button closes it
    root.querySelector('.mt-unused').addEventListener('click', () => {
        root.mtState.unusedOpen = !root.mtState.unusedOpen;
        showUnused(root);
    });
    root.querySelector('.mt-unused-list').addEventListener('click', (e) => {
        const row = e.target.closest('.mt-unused-at');
        const place = row ? root.mtState.unused[Number(row.dataset.i)]?.places[Number(row.dataset.j)] : null;
        if (!place) return;
        root.querySelectorAll('.mt-unused-at.mt-cur').forEach(x => x.classList.remove('mt-cur'));
        row.classList.add('mt-cur');
        root.mtState.goPlace?.(place);
    });
    root.querySelectorAll('.mt-tab').forEach(t => t.addEventListener('click', () => showTab(root, t.dataset.tab)));
    root.querySelectorAll('.mt-col-cards .mt-fold-all').forEach(b => b.addEventListener('click', () => {
        const close = b.dataset.fold === 'close';
        root.querySelectorAll('.mt-card').forEach((card) => {
            if (!card.querySelector('.mt-card-body')) return;
            card.classList.toggle('mt-closed', close);
            if (close) root.mtState.closed.add(card.dataset.card);
            else root.mtState.closed.delete(card.dataset.card);
        });
    }));
    root.querySelectorAll('.mt-col-preview .mt-fold-all').forEach(b => b.addEventListener('click', () => {
        const close = b.dataset.fold === 'close';
        root.querySelectorAll('.mt-msg').forEach((msg) => {
            if (!msg.querySelector('.mt-text')) return;
            msg.classList.toggle('mt-closed', close);
            if (close) root.mtState.closedMsgs.add(Number(msg.dataset.i));
            else root.mtState.closedMsgs.delete(Number(msg.dataset.i));
        });
    }));

    const profileSelect = root.querySelector('.mt-profile');
    if (profileSelect) {
        profileSelect.value = pickedProfile() ?? '';
        profileSelect.addEventListener('change', () => rememberProfile(profileSelect.value));
    }
    trButton?.addEventListener('click', async () => {
        const state = root.mtState;
        if (trButton.classList.contains('mt-busy')) return;
        if (state.tr) {
            state.tr = null;
            trButton.classList.remove('mt-on');
            rerun();
            return;
        }
        const docs = state.result?.cards.flatMap(c => c.docs) ?? [];
        const texts = [...new Set(docs.flatMap(findComments).map(c => c.text))];
        if (!texts.length) {
            toastr.info('주석이 없습니다.');
            return;
        }
        const profileId = profileSelect?.value || pickedProfile();
        const preset = select.value;
        // each finished request shows at once
        const apply = (tr) => {
            if (select.value !== preset) return;
            state.tr = tr;
            trButton.classList.add('mt-on');
            rerun();
        };
        trButton.classList.add('mt-busy');
        try {
            const { tr, fails } = await translateTexts(texts, profileId, apply);
            if ([...tr.values()].some(Boolean)) apply(tr);
            warnFails(fails, palette);
        } catch (error) {
            console.error('[MacroTrace]', error);
            toastr.error(error?.message || String(error));
        } finally {
            trButton.classList.remove('mt-busy');
        }
    });

    /** Redraws with the message that was at the top of the preview still there. */
    const rerunInPlace = () => {
        const col = root.querySelector('.mt-col-preview');
        const top = col.getBoundingClientRect().top;
        const before = [...col.querySelectorAll('.mt-msg')];
        const i = before.findIndex(m => m.getBoundingClientRect().bottom > top);
        const offset = i >= 0 ? before[i].getBoundingClientRect().top - top : 0;
        rerun();
        const same = col.querySelectorAll('.mt-msg')[i];
        if (same) col.scrollTop += same.getBoundingClientRect().top - top - offset;
    };
    // 원문 / 번역: the first visit to 번역 asks for it; after that only paragraphs not seen before are sent
    viewTabs.forEach(tab => tab.addEventListener('click', async () => {
        const state = root.mtState;
        if (tab.dataset.view === 'source') {
            state.trWanted = false;
            if (state.view === 'source') return;
            showView('source');
            rerunInPlace();
            return;
        }
        const texts = [...new Set((state.result?.messages ?? []).flatMap(messageTexts))];
        if (!texts.length) {
            toastr.info('번역할 내용이 없습니다.');
            return;
        }
        const preset = select.value;
        state.trWanted = true;
        // each finished request shows at once; 원문 picked meanwhile stays
        const apply = (tr) => {
            // another preset was picked while waiting: its text is not this one's
            if (select.value !== preset) return;
            state.trOut = tr;
            if (!state.trWanted) return;
            showView('tr');
            rerunInPlace();
        };
        tab.classList.add('mt-busy');
        try {
            const { tr, fails } = await translateTexts(texts, profileSelect?.value || pickedProfile(), apply);
            if ([...tr.values()].some(Boolean)) apply(tr);
            warnFails(fails, palette);
        } catch (error) {
            console.error('[MacroTrace]', error);
            toastr.error(error?.message || String(error));
        } finally {
            tab.classList.remove('mt-busy');
        }
    }));

    // ⟳ on a message: its texts are sent again even if translated before; the old ones stay
    // until the new ones come, and the other messages keep theirs
    root.addEventListener('mt-translate-again', async (e) => {
        const state = root.mtState;
        const i = e.detail;
        const texts = messageTexts(state.result?.messages?.[i] ?? { parts: [] });
        if (!texts.length || state.retrying.has(i)) return;
        const preset = select.value;
        const apply = (tr) => {
            if (select.value !== preset) return;
            state.trOut = new Map([...(state.trOut ?? []), ...[...tr].filter(([, v]) => v)]);
            if (state.view === 'tr') rerunInPlace();
        };
        state.retrying.add(i);
        rerunInPlace();
        try {
            const { tr, fails } = await translateTexts(texts, profileSelect?.value || pickedProfile(), apply, { again: true });
            apply(tr);
            warnFails(fails, palette);
        } catch (error) {
            console.error('[MacroTrace]', error);
            toastr.error(error?.message || String(error));
        } finally {
            state.retrying.delete(i);
            if (select.value === preset && state.view === 'tr') rerunInPlace();
        }
    });

    rerun();
    const shown = callGenericPopup(root, POPUP_TYPE.DISPLAY, '', { large: true, wide: true, allowVerticalScrolling: false });
    // Esc closes the big view first, not the whole tool. The key is caught before the dialog turns it
    // into 'cancel' (Chrome may close anyway on a cancelled 'cancel'); 'cancel' is covered as well.
    const closeZoom = (e) => {
        const zoom = root.querySelector('.mt-zoom');
        if (!zoom) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        zoom.remove();
    };
    const dialog = root.closest('.popup');
    dialog?.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeZoom(e); }, { capture: true });
    dialog?.addEventListener('cancel', closeZoom, { capture: true });
    // a dark theme still gets a light window
    if (palette.darkBg) root.closest('.popup')?.classList.add('mt-light-popup');
    // sticky rows and the big view paint over the cards with the window's own color
    const popupBg = root.closest('.popup') ? getComputedStyle(root.closest('.popup')).backgroundColor : '';
    const alpha = Number(popupBg.match(/rgba?\(([^)]+)\)/)?.[1].split(',')[3] ?? 1);
    root.style.setProperty('--mt-page', popupBg && !popupBg.includes('rgba(0, 0, 0, 0)') && alpha > 0.9 ? popupBg : '#fff');
    await shown;
}
