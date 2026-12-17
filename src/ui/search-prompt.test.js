import { describe, it, expect, vi } from 'vitest';
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const {
  interactiveSearchCheckbox,
  computeWindow,
  computeLayout,
  detailLayout,
  detailBodyLines,
  detailActions,
  pickerRows,
  loadCategoryLabels,
  getCategoryLabel,
  renderMarkdownLines,
  buildDetailLines,
  packFooter,
  footerLine
} = require('./search-prompt');
const { createSearcher } = require('../core/search');
const { stringWidth, stripAnsi } = require('./text');

const LABELS = new Map([
  ['databases', 'Databases & Storage'],
  ['frontend', 'Frontend & UI'],
  ['testing', 'Testing & Quality']
]);

const REGISTRY = [
  { id: 'alpha', name: 'alpha', description: 'Schema migrations for relational databases', category: 'databases', source: 'local' },
  { id: 'beta', name: 'beta', description: '한국어 설명이 있는 프론트엔드 스킬', category: 'frontend', source: 'local' },
  { id: 'gamma', name: 'gamma 😀', description: 'Emoji friendly helper', category: 'testing', source: 'remote-src', repository: 'https://github.com/x/y' },
  { id: 'delta', name: '데이터 도우미', description: 'Data helper with a Korean name', category: 'databases', source: 'local' }
];

function manyItems(n) {
  return Array.from({ length: n }, (_, i) => {
    const id = `item-${String(i).padStart(2, '0')}`;
    return { id, name: id, description: `Description number ${i}`, category: 'testing', source: 'local' };
  });
}

// Keypresses are handled on the next turn of the event loop (setImmediate).
const tick = () => new Promise((r) => setImmediate(r));
const flush = () => new Promise((r) => setImmediate(() => setTimeout(r, 0)));

// The key object readline's emitKeypressEvents gives a single character.
function readlineKey(ch) {
  if (ch === ' ') return { sequence: ch, name: 'space' };
  if (ch === '\r') return { sequence: ch, name: 'return' };
  if (ch === '\n') return { sequence: ch, name: 'enter' };
  if (ch === '\t') return { sequence: ch, name: 'tab' };
  if (ch === '\u007F') return { sequence: ch, name: 'backspace' };
  if (/^[0-9A-Za-z]$/.test(ch)) return { sequence: ch, name: ch.toLowerCase(), shift: /[A-Z]/.test(ch) };
  return { sequence: ch };
}

function harness(registry = REGISTRY, installed = [], opts = {}) {
  const input = new EventEmitter();
  input.isTTY = opts.tty || false;
  input.isRaw = false;
  input.setRawMode = vi.fn((on) => { input.isRaw = on; });
  input.resume = vi.fn();
  input.pause = vi.fn();

  const output = new EventEmitter();
  output.columns = opts.columns || 80;
  output.rows = opts.rows || 30;
  output.writes = [];
  output.write = (s) => { output.writes.push(s); return true; };

  const promise = interactiveSearchCheckbox(registry, installed, {
    input,
    output,
    categoryLabels: LABELS,
    readBody: opts.readBody || (() => null),
    skillPath: () => null,
    promptAction: opts.promptAction || (async () => 'back')
  });
  // Keys are handled asynchronously, so the promise can reject before a test
  // awaits it; tests still assert on it explicitly.
  promise.catch(() => {});

  // One key per event-loop turn, like a person typing.
  const press = async (str, key = {}) => {
    input.emit('keypress', str, key);
    await tick();
  };
  // A burst within one turn, the way readline delivers a paste.
  const burst = async (events) => {
    for (const [str, key] of events) input.emit('keypress', str, key);
    await tick();
  };
  const paste = (text) => burst(Array.from(text, (ch) => [ch, readlineKey(ch)]));
  const keys = {
    up: () => press(undefined, { name: 'up' }),
    down: () => press(undefined, { name: 'down' }),
    pageUp: () => press(undefined, { name: 'pageup' }),
    pageDown: () => press(undefined, { name: 'pagedown' }),
    home: () => press(undefined, { name: 'home' }),
    end: () => press(undefined, { name: 'end' }),
    space: () => press(' ', { name: 'space' }),
    enter: () => press('\r', { name: 'return' }),
    tab: () => press('\t', { name: 'tab' }),
    esc: () => press('\u001B', { name: 'escape' }),
    ctrlC: () => press('\u0003', { name: 'c', ctrl: true }),
    ctrlU: () => press('\u0015', { name: 'u', ctrl: true }),
    backspace: () => press('\u007F', { name: 'backspace' })
  };
  const type = async (text) => { for (const ch of text) await press(ch, readlineKey(ch)); };
  // Raw bytes from one read() of the terminal, decoded by readline itself
  // (the prompt calls readline.emitKeypressEvents on its input).
  const read = async (bytes) => {
    input.emit('data', Buffer.from(bytes, 'utf8'));
    await tick();
  };
  const frames = () => output.writes.filter((w) => w.includes('⌕'));
  const lastFrame = () => stripAnsi((frames().pop() || '').split('\u001B[0J').pop());
  const query = () => ((lastFrame().match(/⌕ (.*?)(?: {2,}| *│|$)/m) || [])[1] || '').trim();
  return { input, output, promise, press, burst, paste, keys, type, read, frames, lastFrame, query };
}

describe('search integration', () => {
  it('uses the shared searcher (ranking is tested in src/core/search.test.js)', () => {
    const { search } = createSearcher(REGISTRY, { categoryLabels: LABELS });
    expect(search('')).toBe(REGISTRY);
    expect(search('프론트엔드').map((p) => p.id)).toEqual(['beta']);
  });
});

describe('computeWindow', () => {
  it('shows everything when it fits', () => {
    expect(computeWindow(0, 3, 5)).toEqual({ start: 0, end: 3 });
    expect(computeWindow(0, 0, 5)).toEqual({ start: 0, end: 0 });
  });

  it('keeps the cursor roughly centred and clamps at both ends', () => {
    expect(computeWindow(0, 20, 5)).toEqual({ start: 0, end: 5 });
    expect(computeWindow(10, 20, 5)).toEqual({ start: 8, end: 13 });
    expect(computeWindow(19, 20, 5)).toEqual({ start: 15, end: 20 });
  });

  it('always contains the cursor', () => {
    for (let count = 1; count < 30; count++) {
      for (let cursor = 0; cursor < count; cursor++) {
        const { start, end } = computeWindow(cursor, count, 4);
        expect(cursor).toBeGreaterThanOrEqual(start);
        expect(cursor).toBeLessThan(end);
        expect(end - start).toBe(Math.min(4, count));
      }
    }
  });
});

describe('computeLayout', () => {
  it('uses the full layout when at least 3 items of 3 rows fit', () => {
    expect(computeLayout(undefined)).toMatchObject({ kind: 'full', pageSize: 5 });
    expect(computeLayout(24, 2)).toMatchObject({ kind: 'full', pageSize: 4, itemRows: 3 });
    expect(computeLayout(30, 2)).toMatchObject({ kind: 'full', pageSize: 6 });
    expect(computeLayout(200, 2)).toMatchObject({ kind: 'full', pageSize: 8 });
  });

  it('falls back to compact, then minimal layouts on short terminals', () => {
    expect(computeLayout(15, 2)).toMatchObject({ kind: 'compact', pageSize: 4, itemRows: 2 });
    expect(computeLayout(12, 2)).toMatchObject({ kind: 'minimal', pageSize: 10, itemRows: 1, footer: true });
    expect(computeLayout(8, 2)).toMatchObject({ kind: 'minimal', pageSize: 6, footer: true });
    expect(computeLayout(3, 2)).toMatchObject({ kind: 'minimal', pageSize: 2, footer: false });
    expect(computeLayout(1, 2)).toMatchObject({ kind: 'minimal', pageSize: 0 });
  });

  it('never needs more rows than the terminal has', () => {
    for (let rows = 1; rows <= 60; rows++) {
      for (const footerLines of [1, 2, 3]) {
        const l = computeLayout(rows, footerLines);
        const chrome = l.kind === 'full' ? 8 + footerLines : l.kind === 'compact' ? 7 : 1 + (l.footer ? 1 : 0);
        expect(chrome + l.pageSize * l.itemRows).toBeLessThanOrEqual(rows);
      }
    }
  });
});

describe('loadCategoryLabels / getCategoryLabel', () => {
  it('reads labels from the shipped categories.json', () => {
    const labels = loadCategoryLabels();
    expect(labels.get('frontend')).toBe('Frontend & UI');
  });

  it('returns an empty map for a missing file', () => {
    expect(loadCategoryLabels(path.join(os.tmpdir(), 'does-not-exist-categories.json')).size).toBe(0);
  });

  it('falls back to the raw id', () => {
    expect(getCategoryLabel({ category: 'frontend' }, LABELS)).toBe('Frontend & UI');
    expect(getCategoryLabel({ category: 'unknown' }, LABELS)).toBe('unknown');
    expect(getCategoryLabel({}, LABELS)).toBe('');
  });
});

describe('footerLine', () => {
  it('keeps whole hints that fit on one line, in order', () => {
    const keys = [['Space', 'toggle'], ['Enter', 'details'], ['Tab', 'install']];
    expect(stripAnsi(footerLine(keys, 80))).toBe('Space toggle • Enter details • Tab install');
    expect(stripAnsi(footerLine(keys, 30))).toBe('Space toggle • Enter details');
    expect(footerLine(keys, 5)).toBe('');
  });
});

describe('packFooter', () => {
  it('fits every line in the width', () => {
    const keys = [['Type', 'search'], ['Space', 'toggle'], ['Enter', 'details'], ['Tab', 'install selected'], ['Esc', 'back']];
    for (const w of [20, 40, 80]) {
      for (const line of packFooter(keys, w)) expect(stringWidth(line)).toBeLessThanOrEqual(w);
    }
    expect(packFooter(keys, 200)).toHaveLength(1);
  });
});

describe('renderMarkdownLines', () => {
  const body = [
    '# Title',
    '',
    'A paragraph with `inline code` and **bold** text that is long enough to need wrapping in a narrow box.',
    '',
    '- bullet item that also goes on for quite a while so it wraps',
    '1. numbered step',
    '> a quote',
    '```js',
    'const veryLongVariableName = someFunctionCall(withArguments, andMoreArguments, andEvenMore);',
    '```',
    '한국어 문단도 올바르게 줄바꿈되어야 합니다 한국어 문단도 올바르게 줄바꿈되어야 합니다'
  ].join('\n');

  it('never exceeds the width', () => {
    for (const w of [20, 40, 76]) {
      for (const line of renderMarkdownLines(body, w)) expect(stringWidth(line)).toBeLessThanOrEqual(w);
    }
  });

  it('renders headings, bullets, code and inline markup without markers', () => {
    const text = renderMarkdownLines(body, 76).map(stripAnsi).join('\n');
    expect(text).toContain('█ Title');
    expect(text).toContain('• bullet item');
    expect(text).toContain('1. numbered step');
    expect(text).toContain('inline code');
    expect(text).not.toContain('`inline code`');
    expect(text).not.toContain('**bold**');
    expect(text).not.toContain('```');
    expect(text).toContain('    const veryLong');
  });
});

describe('buildDetailLines', () => {
  const remote = REGISTRY[2];

  it('shows category label, source and repository in the header', () => {
    const text = buildDetailLines(remote, { termWidth: 80, categoryLabel: 'Testing & Quality' }).map(stripAnsi).join('\n');
    expect(text).toMatch(/Category:\s+Testing & Quality/);
    expect(text).toMatch(/Source:\s+remote-src/);
    expect(text).toMatch(/Repository:\s+https:\/\/github\.com\/x\/y/);
  });

  it('falls back to the description with a sync hint for unsynced remote skills', () => {
    const text = buildDetailLines(remote, { termWidth: 80, body: null }).map(stripAnsi).join('\n');
    expect(text).toContain('Emoji friendly helper');
    expect(text).toContain('synced');
  });

  it('does not show the sync hint for bundled skills', () => {
    const text = buildDetailLines(REGISTRY[0], { termWidth: 80, body: null }).map(stripAnsi).join('\n');
    expect(text).not.toContain('synced');
  });

  it('caps long bodies and says how many lines were hidden', () => {
    const body = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    const lines = buildDetailLines(remote, { termWidth: 80, body, maxLines: 60, skillPath: '/tmp/x/SKILL.md' }).map(stripAnsi);
    const text = lines.join('\n');
    expect(text).toContain('line 59');
    expect(text).not.toContain('line 60');
    expect(text).toContain('… 140 more lines');
    expect(text).toContain('/tmp/x/SKILL.md');
    expect(lines.length).toBeLessThan(90);
  });

  it('fits header, body and action picker into the terminal height', () => {
    const body = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    for (const rows of [24, 30, 40, 50]) {
      const reservedRows = 7; // picker: message, 4 choices, blank, help line
      const lines = buildDetailLines(remote, { termWidth: 80, rows, reservedRows, body, skillPath: '/x/SKILL.md' }).map(stripAnsi);
      expect(lines.length + reservedRows).toBeLessThanOrEqual(rows);
      expect(lines[1]).toMatch(/Name:\s+gamma/);
      expect(lines.join('\n')).toMatch(/… \d+ more lines · full text: \/x\/SKILL\.md/);
    }
    // Tall terminals still stop at 60 body lines; 80x24 shows 7; shorter
    // ones shrink the body (and the header) instead of scrolling.
    expect(detailBodyLines(500, 7)).toBe(60);
    expect(detailBodyLines(24, 7)).toBe(7);
    expect(detailBodyLines(15, 7)).toBe(2);
    expect(detailBodyLines(10, 7)).toBe(0);
    expect(detailBodyLines(undefined)).toBe(60);
  });

  it('shrinks header and body on short terminals instead of scrolling the header away', () => {
    expect(detailLayout(24, 7)).toMatchObject({ kind: 'full', bodyLines: 7 });
    expect(detailLayout(23, 7)).toMatchObject({ kind: 'compact', bodyLines: 10 });
    expect(detailLayout(15, 7)).toMatchObject({ kind: 'compact', bodyLines: 2 });
    expect(detailLayout(13, 7)).toMatchObject({ kind: 'minimal', bodyLines: 2 });
    expect(detailLayout(11, 7)).toMatchObject({ kind: 'minimal', bodyLines: 0 });
    expect(detailLayout(9, 7)).toMatchObject({ kind: 'minimal', bodyLines: 0, maxRows: 2 });
    expect(detailLayout(5, 7)).toMatchObject({ kind: 'minimal', maxRows: 0 });

    const body = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    const at15 = buildDetailLines(remote, { termWidth: 80, rows: 15, reservedRows: 7, body, skillPath: '/x/SKILL.md' }).map(stripAnsi);
    expect(at15).toHaveLength(8);
    expect(at15[1]).toMatch(/Name:\s+gamma/);
    expect(at15[2]).toMatch(/ID:\s+gamma/);
    expect(at15[3]).toMatch(/Status:\s+Not selected/);
    expect(at15[at15.length - 1]).toMatch(/… 198 more lines · full text: \/x\/SKILL\.md/);

    const at11 = buildDetailLines(remote, { termWidth: 80, rows: 11, reservedRows: 7, body, skillPath: '/x/SKILL.md' }).map(stripAnsi);
    expect(at11).toHaveLength(4);
    expect(at11[0]).toMatch(/Name:\s+gamma/);
    expect(at11[2]).toMatch(/Status:/);
    expect(at11[3]).toMatch(/… 200 more lines/);
  });

  it('keeps every detail line within narrow terminals, Status included', () => {
    const p = { ...remote, id: 'some-source--a-rather-long-plugin-identifier', name: 'a rather long plugin name' };
    for (let termWidth = 8; termWidth <= 40; termWidth++) {
      for (const opts of [{ isSelected: true }, { isInstalled: true }, { body: '# T\n\n' + 'word '.repeat(80) }]) {
        const lines = buildDetailLines(p, { termWidth, rows: 30, reservedRows: 7, categoryLabel: 'Testing & Quality', ...opts });
        for (const l of lines) expect(stringWidth(l), `${termWidth}: ${stripAnsi(l)}`).toBeLessThan(termWidth);
      }
    }
    const narrow = buildDetailLines(p, { termWidth: 24, rows: 30, isSelected: true }).map(stripAnsi);
    expect(narrow.find((l) => l.includes('Status:'))).toMatch(/^ Status: Selected f…$/);
  });

  it('sizes the action picker, wrapped lines included', () => {
    const choices = detailActions({ isInstalled: false, isSelected: false, selectedCount: 2, termWidth: 80 });
    expect(choices.map((c) => c.value)).toEqual(['toggle', 'install_single', 'install_selected', 'back']);
    expect(pickerRows(choices, 80)).toBe(7);
    // Narrow terminals get short labels; what still wraps is counted.
    const short = detailActions({ isInstalled: false, isSelected: true, selectedCount: 12, termWidth: 30 });
    expect(short.map((c) => c.name)).toEqual(['○ Deselect', '📥 Install now', '📥 Install 12 selected', '⬅️ Back']);
    expect(pickerRows(short, 30)).toBe(7);
    expect(pickerRows(short, 16)).toBeGreaterThan(7);
  });

  it('counts at least the rows the real action picker renders, at every width', async () => {
    const { select } = require('@inquirer/prompts');
    const { CLACK_THEME } = require('../utils/installer');
    // Height of the first frame @inquirer/select writes on a `columns`-wide
    // terminal (cursor movements stripped; a trailing newline is a blank row).
    const renderedRows = async (choices, columns) => {
      const chunks = [];
      const output = new Writable({ write(chunk, enc, cb) { chunks.push(String(chunk)); cb(); } });
      Object.assign(output, { columns, rows: 60, isTTY: true });
      const controller = new AbortController();
      const done = select({ message: 'Select action:', choices, theme: CLACK_THEME },
        { input: new PassThrough(), output, signal: controller.signal }).catch(() => {});
      for (let i = 0; i < 20 && !chunks.some((c) => stripAnsi(c).includes('Select')); i++) {
        await new Promise((r) => setImmediate(r));
      }
      controller.abort();
      await done;
      const frame = chunks.find((c) => stripAnsi(c).includes('Select'));
      return stripAnsi(frame).split('\n').length;
    };
    const states = [
      { isInstalled: false, isSelected: false, selectedCount: 0 },
      { isInstalled: false, isSelected: true, selectedCount: 12 },
      { isInstalled: true, isSelected: false, selectedCount: 1 }
    ];
    for (let columns = 8; columns <= 80; columns++) {
      for (const state of states) {
        const choices = detailActions({ ...state, termWidth: columns });
        const rendered = await renderedRows(choices, columns);
        const counted = pickerRows(choices, columns);
        expect(counted, `${columns} cols`).toBeGreaterThanOrEqual(rendered);
        if (columns >= 25) expect(counted, `${columns} cols`).toBe(rendered);
      }
    }
  });

  it('caps a long description the same way and keeps the sync hint', () => {
    const p = { ...remote, description: Array.from({ length: 80 }, (_, i) => `para ${i}`).join('\n') };
    const lines = buildDetailLines(p, { termWidth: 80, rows: 24, reservedRows: 4 }).map(stripAnsi);
    expect(lines.length + 4).toBeLessThanOrEqual(24);
    expect(lines.join('\n')).toMatch(/more lines/);
    expect(lines.join('\n')).toContain('synced');
  });

  it('renders a huge hostile body quickly', () => {
    const body = '\u001B]'.repeat(100000) + 'x'.repeat(300000);
    const t = Date.now();
    const lines = buildDetailLines(remote, { termWidth: 80, rows: 30, body });
    expect(Date.now() - t).toBeLessThan(1000);
    for (const l of lines) expect(l).not.toMatch(/\u001B\]/);
  });

  it('sanitizes the body and keeps every line within the terminal', () => {
    const body = '# Evil\u001B]0;title\u0007\n\u001B[2Jtext 한국어 '.repeat(5);
    const lines = buildDetailLines({ ...remote, name: 'n\u001B[31m' }, { termWidth: 50, body });
    for (const l of lines) {
      expect(l).not.toMatch(/\u001B\]|\u001B\[2J|\u0007/);
      expect(stringWidth(l)).toBeLessThanOrEqual(50);
    }
  });
});

describe('interactiveSearchCheckbox', () => {
  it('resolves null on Esc and restores the terminal', async () => {
    const exitListeners = process.listenerCount('exit');
    const h = harness(REGISTRY, [], { tty: true });
    expect(h.input.setRawMode).toHaveBeenLastCalledWith(true);
    expect(h.input.listenerCount('keypress')).toBe(1);
    expect(h.output.listenerCount('resize')).toBe(1);

    await h.keys.esc();
    await expect(h.promise).resolves.toBeNull();
    expect(h.input.setRawMode).toHaveBeenLastCalledWith(false);
    expect(h.output.writes.join('')).toMatch(/\u001B\[\?25h$/);
    expect(h.input.listenerCount('keypress')).toBe(0);
    expect(h.output.listenerCount('resize')).toBe(0);
    expect(h.input.pause).toHaveBeenCalled();
    expect(process.listenerCount('exit')).toBe(exitListeners);
  });

  it("rejects with Error('force closed') on Ctrl+C", async () => {
    const h = harness();
    await h.keys.ctrlC();
    await expect(h.promise).rejects.toThrow('force closed');
    expect(h.input.listenerCount('keypress')).toBe(0);
  });

  it('toggles with Space and resolves the selection on Tab', async () => {
    const h = harness();
    await h.keys.space();
    await h.keys.down();
    await h.keys.down();
    await h.keys.space();
    await h.keys.down();
    await h.keys.space();
    await h.keys.space(); // untoggle delta
    expect(h.lastFrame()).toContain('2 selected / 4 results');
    await h.keys.tab();
    await expect(h.promise).resolves.toEqual(['alpha', 'gamma']);
  });

  it('does not select installed plugins (array or Set)', async () => {
    const h = harness(REGISTRY, new Set(['alpha']));
    await h.keys.space();
    expect(h.lastFrame()).toContain('alpha installed');
    await h.keys.tab();
    await expect(h.promise).resolves.toEqual([]);
  });

  it('filters as you type, including Korean and pasted chunks', async () => {
    const h = harness();
    await h.type('프론트');
    expect(h.lastFrame()).toContain('⌕ 프론트');
    expect(h.lastFrame()).toContain('1 results');
    await h.keys.space();
    await h.keys.ctrlU();
    expect(h.lastFrame()).toContain('Search…');
    await h.press('alp', {}); // pasted chunk
    expect(h.lastFrame()).toContain('⌕ alp');
    await h.keys.space();
    await h.keys.tab();
    await expect(h.promise).resolves.toEqual(['beta', 'alpha']);
  });

  it('ignores control characters, escape sequences and modified keys', async () => {
    const h = harness();
    await h.press('\u001B[31m', {});
    await h.press('\u0007', { name: 'g', ctrl: true });
    await h.press('x', { name: 'x', meta: true });
    await h.press(undefined, { name: 'f1' });
    expect(h.lastFrame()).toContain('Search…');
    await h.keys.esc();
    await h.promise;
  });

  it('removes whole graphemes on Backspace', async () => {
    const h = harness();
    await h.type('ga😀');
    await h.keys.backspace();
    expect(h.lastFrame()).toMatch(/⌕ ga\s+│/);
    await h.keys.backspace();
    await h.keys.backspace();
    await h.keys.backspace(); // extra backspace on empty query is a no-op
    expect(h.lastFrame()).toContain('Search…');
    await h.keys.esc();
    await h.promise;
  });

  it('supports wrap-around, Home/End and PageUp/PageDown', async () => {
    const items = manyItems(20);
    const h = harness(items, [], { rows: 24 }); // pageSize 4
    await h.keys.up(); // wraps to the last item
    await h.keys.space();
    await h.keys.home();
    await h.keys.space();
    await h.keys.pageDown(); // 0 -> 4
    await h.keys.space();
    await h.keys.end();
    await h.keys.pageUp(); // 19 -> 15
    await h.keys.space();
    await h.keys.end();
    await h.keys.down(); // wraps to the first item
    await h.keys.down();
    await h.keys.space();
    await h.keys.tab();
    await expect(h.promise).resolves.toEqual(['item-19', 'item-00', 'item-04', 'item-15', 'item-01']);
  });

  it('opens the detail view on Enter and applies the toggle action', async () => {
    const prompts = [];
    let answer;
    const promptAction = (config) => {
      prompts.push(config);
      return new Promise((r) => { answer = r; });
    };
    const h = harness(REGISTRY, [], { promptAction, readBody: (p) => (p.id === 'alpha' ? '# Alpha\n\nFull body text' : null) });

    await h.keys.enter();
    // Keys pressed while the detail view is open must not reach the list
    // (no second detail view, no toggles, no resolve).
    await h.keys.enter();
    await h.keys.space();
    await h.keys.tab();
    await flush();
    expect(prompts).toHaveLength(1);
    expect(prompts[0].choices.map((c) => c.value)).toEqual(['toggle', 'install_single', 'back']);
    const detail = stripAnsi(h.output.writes.join(''));
    expect(detail).toContain('Full body text');
    expect(detail).toMatch(/Category:\s+Databases & Storage/);

    answer('toggle');
    await flush();
    expect(h.input.listenerCount('keypress')).toBe(1);
    expect(h.lastFrame()).toContain('1 selected');

    // A second round trip still leaves exactly one listener.
    await h.keys.enter();
    await flush();
    answer('back');
    await flush();
    expect(h.input.listenerCount('keypress')).toBe(1);

    await h.keys.tab();
    await expect(h.promise).resolves.toEqual(['alpha']);
  });

  it('ignores keys queued behind Enter in the same burst', async () => {
    const prompts = [];
    const h = harness(REGISTRY, [], { promptAction: (config) => { prompts.push(config); return new Promise(() => {}); } });
    await h.burst([['\r', { name: 'return' }], [' ', { name: 'space' }], ['\t', { name: 'tab' }]]);
    await flush();
    expect(prompts).toHaveLength(1);
    let settled = false;
    h.promise.then(() => { settled = true; }, () => { settled = true; });
    await flush();
    expect(settled).toBe(false);
  });

  it('offers "install selected" only when something is selected', async () => {
    const prompts = [];
    const h = harness(REGISTRY, ['alpha'], {
      promptAction: async (config) => { prompts.push(config); return 'back'; }
    });
    await h.keys.enter();
    await flush();
    expect(prompts[0].choices.map((c) => c.value)).toEqual(['back']);
    await h.keys.down();
    await h.keys.space();
    await h.keys.enter();
    await flush();
    expect(prompts[1].choices.map((c) => c.value)).toEqual(['toggle', 'install_single', 'install_selected', 'back']);
    await h.keys.esc();
    await h.promise;
  });

  it('resolves [id] for "install this plugin immediately"', async () => {
    const h = harness(REGISTRY, [], { promptAction: async () => 'install_single' });
    await h.keys.down();
    await h.keys.enter();
    await expect(h.promise).resolves.toEqual(['beta']);
  });

  it('resolves the selection for "install all selected"', async () => {
    const h = harness(REGISTRY, [], { promptAction: async () => 'install_selected' });
    await h.keys.space();
    await h.keys.down();
    await h.keys.space();
    await h.keys.enter();
    await expect(h.promise).resolves.toEqual(['alpha', 'beta']);
  });

  it('returns to the list when the detail prompt is cancelled with Esc', async () => {
    const h = harness(REGISTRY, [], {
      promptAction: async () => { const e = new Error('aborted'); e.name = 'AbortPromptError'; throw e; }
    });
    await h.keys.enter();
    await flush();
    expect(h.input.listenerCount('keypress')).toBe(1);
    await h.keys.esc();
    await expect(h.promise).resolves.toBeNull();
  });

  it('rejects force closed on Ctrl+C inside the detail prompt', async () => {
    const h = harness(REGISTRY, [], {
      tty: true,
      promptAction: async () => { const e = new Error('closed'); e.name = 'ExitPromptError'; throw e; }
    });
    await h.keys.enter();
    await expect(h.promise).rejects.toThrow('force closed');
    expect(h.input.listenerCount('keypress')).toBe(0);
    expect(h.input.setRawMode).toHaveBeenLastCalledWith(false);
  });

  it('fits the detail screen and the action picker into the terminal', async () => {
    let detailLines = 0;
    let reserved = 0;
    const body = Array.from({ length: 300 }, (_, i) => `body line ${i}`).join('\n');
    const h = harness(REGISTRY, [], {
      rows: 24,
      readBody: () => body,
      promptAction: async (config) => {
        const written = stripAnsi(h.output.writes.join('').split('\u001B[0J').pop());
        detailLines = written.replace(/\n$/, '').split('\n').length;
        reserved = config.choices.length + 3;
        return 'back';
      }
    });
    await h.keys.enter();
    await flush();
    expect(detailLines).toBeGreaterThan(10);
    expect(detailLines + reserved).toBeLessThanOrEqual(24);
    await h.keys.esc();
    await h.promise;
  });

  it('re-renders on resize with a layout that fits the terminal', async () => {
    const h = harness(manyItems(30), [], { rows: 40, columns: 100 });
    const tall = h.lastFrame().split('\n').length;
    h.output.rows = 24;
    h.output.columns = 50;
    h.output.emit('resize');
    const frame = h.lastFrame();
    const lines = frame.split('\n');
    expect(lines.length).toBeLessThan(tall);
    expect(lines.length).toBeLessThanOrEqual(24);
    for (const l of lines) expect(stringWidth(l)).toBeLessThanOrEqual(50);
    await h.keys.esc();
    await h.promise;
    expect(h.output.listenerCount('resize')).toBe(0);
  });

  it('keeps the whole frame within short terminals, query line included', async () => {
    for (const rows of [8, 12, 15, 24]) {
      for (const columns of [16, 40, 80]) {
        const h = harness(manyItems(30), [], { rows, columns });
        const check = (label) => {
          const lines = h.lastFrame().split('\n');
          expect(lines.length, `${rows}x${columns} ${label}`).toBeLessThanOrEqual(rows);
          expect(lines.some((l) => l.includes('⌕')), `${rows}x${columns} ${label}`).toBe(true);
          for (const l of lines) expect(stringWidth(l)).toBeLessThanOrEqual(columns);
          // The erase sequence goes back exactly to the top of the frame.
          expect(h.output.writes.join('')).not.toMatch(new RegExp(`\\u001B\\[${rows}A`));
        };
        check('initial');
        await h.keys.down();
        check('after down');
        await h.type('item-1');
        check('after typing');
        expect(h.lastFrame()).toContain('item-1');
        await h.type('zzzz');
        check('no results');
        await h.keys.ctrlU();
        await h.keys.end();
        check('at the end');
        await h.keys.esc();
        await h.promise;
      }
    }
  });

  it('fits list frames into short, narrow terminals and keeps the query visible', async () => {
    for (const rows of [8, 12, 15, 24]) {
      for (let columns = 16; columns <= 34; columns++) {
        const h = harness(manyItems(30), [], { rows, columns });
        const check = (label) => {
          const lines = h.lastFrame().split('\n');
          expect(lines.length, `${rows}x${columns} ${label}`).toBeLessThanOrEqual(rows);
          for (const l of lines) expect(stringWidth(l), `${rows}x${columns} ${label}: ${l}`).toBeLessThanOrEqual(columns);
        };
        check('initial');
        await h.type('item-1');
        check('typed');
        // The whole query stays visible; the status gives way first.
        expect(h.lastFrame(), `${rows}x${columns}`).toMatch(/⌕ item-1( |$)/m);
        await h.type('zz');
        check('no results');
        expect(h.lastFrame(), `${rows}x${columns}`).toMatch(/⌕ item-1zz( |$)/m);
        expect(h.lastFrame()).toMatch(/No match/);
        await h.keys.esc();
        await h.promise;
      }
    }
  });

  it('shows the selection status in the one-line layout when there is room', async () => {
    const wide = harness(manyItems(30), [], { rows: 8, columns: 27 });
    await wide.type('item');
    expect(wide.lastFrame().split('\n')[0]).toMatch(/⌕ item\s+0 sel · 1\/30$/);
    await wide.keys.esc();
    await wide.promise;
    const narrow = harness(manyItems(30), [], { rows: 8, columns: 20 });
    await narrow.type('item');
    expect(narrow.lastFrame().split('\n')[0]).toMatch(/⌕ item\s+1\/30$/);
    await narrow.type('-1');
    expect(narrow.lastFrame().split('\n')[0]).toMatch(/⌕ item-1\s+1\/10$/);
    await narrow.keys.esc();
    await narrow.promise;
  });

  it('fits the detail screen and the action picker into short, narrow terminals', async () => {
    const body = Array.from({ length: 300 }, (_, i) => `body line ${i}`).join('\n');
    for (const rows of [8, 12, 15, 24]) {
      for (const columns of [16, 20, 24, 27, 30, 34, 80]) {
        let detail = null;
        let reserved = 0;
        const h = harness(REGISTRY, [], {
          rows,
          columns,
          readBody: () => body,
          promptAction: async (config) => {
            const written = stripAnsi(h.output.writes.join('').split('\u001B[0J').pop());
            detail = written === '' ? [] : written.replace(/\n$/, '').split('\n');
            reserved = pickerRows(config.choices, columns);
            return 'back';
          }
        });
        await h.keys.space();
        await h.keys.down();
        await h.keys.enter();
        await flush();
        const label = `${rows}x${columns}`;
        expect(detail, label).not.toBeNull();
        if (reserved < rows) expect(detail.length + reserved, label).toBeLessThanOrEqual(rows);
        for (const l of detail) expect(stringWidth(l), `${label}: ${l}`).toBeLessThan(columns);
        if (rows - reserved >= 3) {
          expect(detail.join('\n'), label).toMatch(/Name:/);
          expect(detail.join('\n'), label).toMatch(/Status:/);
        }
        await h.keys.esc();
        await h.promise;
      }
    }
  });

  it('shows two-row items in the compact layout and one-row items in the minimal one', async () => {
    const compact = harness(manyItems(30), [], { rows: 15, columns: 80 });
    expect(compact.lastFrame()).toContain('Discover plugins');
    expect(compact.lastFrame()).toContain('Description number 0');
    await compact.keys.esc();
    await compact.promise;

    const minimal = harness(manyItems(30), [], { rows: 8, columns: 80 });
    const lines = minimal.lastFrame().split('\n');
    expect(lines[0]).toMatch(/⌕ Search…\s+0 sel · 1\/30/);
    expect(lines[1]).toMatch(/❯ ○ item-00 {2}Description number 0/);
    expect(lines[6]).toContain('item-05');
    expect(lines[7]).toContain('Space toggle');
    await minimal.keys.esc();
    await minimal.promise;
  });

  it('keeps every rendered line within the terminal width with wide text', async () => {
    const wide = [
      { id: 'w1', name: '한국어 이름 '.repeat(10), description: '日本語の説明 😀 '.repeat(20), category: 'frontend' },
      { id: 'w2', name: 'x'.repeat(200), description: 'y'.repeat(300), category: 'testing' }
    ];
    for (const columns of [40, 60, 80, 120]) {
      const h = harness(wide, [], { columns });
      await h.press('한국어'.repeat(15), {});
      for (const l of h.lastFrame().split('\n')) expect(stringWidth(l)).toBeLessThanOrEqual(columns);
      await h.keys.esc();
      await h.promise;
    }
  });

  it('keeps the search box borders aligned', async () => {
    const h = harness();
    await h.type('데이터');
    const [, top, middle, bottom] = h.lastFrame().split('\n');
    expect(stringWidth(middle)).toBe(stringWidth(top));
    expect(stringWidth(bottom)).toBe(stringWidth(top));
    await h.keys.esc();
    await h.promise;
  });

  it('erases exactly the previous frame before redrawing', async () => {
    const h = harness(REGISTRY, [], { rows: 30 });
    const firstFrame = h.lastFrame();
    await h.keys.down();
    const last = h.output.writes[h.output.writes.length - 1];
    const up = Number((last.match(/^\r\u001B\[(\d+)A/) || [])[1]);
    expect(up).toBe(firstFrame.split('\n').length - 1);
    await h.keys.esc();
    await h.promise;
  });
});

describe('interactiveSearchCheckbox paste handling', () => {
  it('treats a pasted burst as query text: spaces never toggle, line breaks never open details', async () => {
    const promptAction = vi.fn(async () => 'back');
    const h = harness(REGISTRY, [], { promptAction });
    const framesBefore = h.frames().length;
    await h.paste('react hooks best\n');
    expect(h.frames().length - framesBefore).toBe(1); // one search + render per burst
    expect(h.lastFrame()).toContain('⌕ react hooks best');
    expect(h.lastFrame()).toContain('0 selected');
    expect(promptAction).not.toHaveBeenCalled();
    await h.keys.ctrlU();
    await h.keys.tab();
    await expect(h.promise).resolves.toEqual([]);
  });

  it('turns pasted line breaks and tabs into single spaces and drops control characters', async () => {
    const h = harness();
    // readline turns an escape sequence into one keypress without `str`.
    const colour = [undefined, { sequence: '\u001B[31m', code: '[31m' }];
    await h.burst([
      ...Array.from('  alpha\r\n\tbeta\u0007', (ch) => [ch, readlineKey(ch)]),
      colour,
      ...Array.from('  gamma\u0002', (ch) => [ch, readlineKey(ch)])
    ]);
    expect(h.lastFrame()).toMatch(/⌕ alpha beta gamma +│/);
    await h.keys.esc();
    await h.promise;
  });

  it('treats a multi-character chunk with spaces as text', async () => {
    const h = harness();
    await h.press('schema migrations', {});
    expect(h.lastFrame()).toContain('⌕ schema migrations');
    expect(h.lastFrame()).toContain('0 selected / 1 results');
    await h.keys.tab();
    await expect(h.promise).resolves.toEqual([]);
  });

  // One read() from the terminal holding several keys: type-ahead, a slow
  // SSH or mosh link, an IME commit followed by a key.
  it.each([
    ['reacy⌫t', 'reacy\u007Ft', 'react'], // DEL (Backspace)
    ['reacy^Ht', 'reacy\bt', 'react'], // BS (Ctrl+H)
    ['abc^Uxyz', 'abc\u0015xyz', 'xyz'],
    ['go⌫⌫rust', 'go\u007F\u007Frust', 'rust'],
    ['데이타⌫터', '데이타\u007F터', '데이터'],
    ['ga😀⌫', 'ga😀\u007F', 'ga'], // whole graphemes
    ['abc^U', 'abc\u0015', ''],
    ['⌫⌫ab', '\u007F\u007Fab', 'ab'] // extra Backspace on an empty query
  ])('applies Backspace and Ctrl+U in order within one read: %s', async (label, bytes, expected) => {
    const h = harness();
    await h.read(bytes);
    expect(h.query()).toBe(expected || 'Search…');
    await h.keys.esc();
    await expect(h.promise).resolves.toBeNull();
  });

  it('applies edits inside a multi-character keypress and a readline burst alike', async () => {
    const h = harness();
    await h.press('reacy\u007Ft hooks\u0015alp', {});
    expect(h.query()).toBe('alp');
    await h.burst([
      ['x', { name: 'x' }],
      ['\u007F', { name: 'backspace' }],
      ['\u0015', { name: 'u', ctrl: true }],
      ['b', { name: 'b' }],
      ['e', { name: 'e' }]
    ]);
    expect(h.query()).toBe('be');
    await h.keys.tab();
    await expect(h.promise).resolves.toEqual([]);
  });

  it('still ignores Enter and Space toggles inside a read with text', async () => {
    const promptAction = vi.fn(async () => 'back');
    const h = harness(REGISTRY, [], { promptAction });
    await h.read('alpha\r');
    await h.read(' beta\n');
    expect(h.query()).toBe('alpha beta');
    expect(h.lastFrame()).toContain('0 selected');
    expect(promptAction).not.toHaveBeenCalled();
    // The same keys on their own still act.
    await h.keys.ctrlU();
    await h.read(' ');
    expect(h.lastFrame()).toContain('1 selected');
    await h.read('\r');
    await flush();
    expect(promptAction).toHaveBeenCalledTimes(1);
    await h.keys.esc();
    await h.promise;
  });

  it('honours Esc inside a burst', async () => {
    const h = harness();
    await h.burst([['a', { name: 'a' }], [undefined, { name: 'escape', meta: true }], ['b', { name: 'b' }]]);
    await expect(h.promise).resolves.toBeNull();
  });

  it('still honours Ctrl+C inside a burst', async () => {
    const h = harness();
    await h.burst([['a', { name: 'a' }], ['\u0003', { name: 'c', ctrl: true }], ['b', { name: 'b' }]]);
    await expect(h.promise).rejects.toThrow('force closed');
  });

  it('applies navigation keys of a burst to the updated results', async () => {
    const items = manyItems(20);
    const expected = createSearcher(items, { categoryLabels: LABELS }).search('1');
    const h = harness(items);
    await h.burst([['1', { name: '1' }], [undefined, { name: 'down' }]]);
    // "1" is a whole word in item-01's description and starts a word in
    // item-10..19; Down moves from the first new result to the second.
    expect(h.lastFrame()).toContain('11 results');
    expect(h.lastFrame()).toContain(`❯ ○ ${expected[1].id}`);
    await h.keys.space();
    await h.keys.tab();
    await expect(h.promise).resolves.toEqual([expected[1].id]);
  });

  it('handles a long paste with one search and stays fast', async () => {
    const h = harness();
    const text = 'Use when implementing any feature or bugfix, before writing implementation code';
    const t = Date.now();
    await h.paste(text.repeat(5));
    expect(Date.now() - t).toBeLessThan(500);
    const shown = h.lastFrame().split('\n')[2];
    expect(shown).toContain('⌕ …'); // long queries show their end
    await h.keys.esc();
    await h.promise;
  });
});
