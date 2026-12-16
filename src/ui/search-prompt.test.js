import { describe, it, expect, vi } from 'vitest';
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const {
  interactiveSearchCheckbox,
  buildFuse,
  searchRegistry,
  computeWindow,
  computePageSize,
  loadCategoryLabels,
  getCategoryLabel,
  renderMarkdownLines,
  buildDetailLines,
  packFooter
} = require('./search-prompt');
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

const flush = () => new Promise((r) => setTimeout(r, 0));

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

  const press = (str, key = {}) => input.emit('keypress', str, key);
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
  const type = (text) => { for (const ch of text) press(ch, {}); };
  const lastFrame = () => {
    const frame = output.writes.filter((w) => w.includes('Discover plugins')).pop() || '';
    return stripAnsi(frame.split('\u001B[0J').pop());
  };
  return { input, output, promise, press, keys, type, lastFrame };
}

describe('searchRegistry / buildFuse', () => {
  const fuse = buildFuse(REGISTRY, LABELS);

  it('returns the registry unchanged for an empty query', () => {
    expect(searchRegistry(fuse, REGISTRY, '')).toBe(REGISTRY);
    expect(searchRegistry(fuse, REGISTRY, '   ')).toBe(REGISTRY);
  });

  it('ranks an exact name match first', () => {
    const registry = [
      { id: 'react-native-pro', name: 'react-native-pro', description: 'react react react native expert', category: 'frontend' },
      { id: 'reactive-streams', name: 'reactive-streams', description: 'react to events', category: 'frontend' },
      { id: 'react', name: 'react', description: 'Components', category: 'frontend' }
    ];
    const results = searchRegistry(buildFuse(registry, LABELS), registry, 'react');
    expect(results[0].id).toBe('react');
  });

  it('weights name above description', () => {
    const registry = [
      { id: 'one', name: 'helper', description: 'Mentions kubernetes deep inside a long description about many other things', category: 'testing' },
      { id: 'two', name: 'kubernetes-ops', description: 'Cluster operations', category: 'testing' }
    ];
    const results = searchRegistry(buildFuse(registry, LABELS), registry, 'kubernetes');
    expect(results.map((p) => p.id)).toEqual(['two', 'one']);
  });

  it('matches words late in long descriptions (ignoreLocation)', () => {
    const registry = [{ id: 'x', name: 'x', description: `${'filler words '.repeat(30)}observability`, category: 'testing' }];
    expect(searchRegistry(buildFuse(registry, LABELS), registry, 'observability')).toHaveLength(1);
  });

  it('matches Korean queries against Korean descriptions and names', () => {
    expect(searchRegistry(fuse, REGISTRY, '프론트엔드').map((p) => p.id)).toEqual(['beta']);
    expect(searchRegistry(fuse, REGISTRY, '데이터')[0].id).toBe('delta');
  });

  it('matches the category label as a weak signal', () => {
    const ids = searchRegistry(fuse, REGISTRY, 'Storage').map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['alpha', 'delta']));
  });

  it('tolerates a typo', () => {
    expect(searchRegistry(fuse, REGISTRY, 'migratoins').map((p) => p.id)).toContain('alpha');
  });

  it('returns nothing for unrelated queries', () => {
    expect(searchRegistry(fuse, REGISTRY, 'zzqqxx')).toEqual([]);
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

describe('computePageSize', () => {
  it('adapts to the terminal height within [3, 8]', () => {
    expect(computePageSize(undefined)).toBe(5);
    expect(computePageSize(10)).toBe(3);
    expect(computePageSize(24)).toBe(4);
    expect(computePageSize(30)).toBe(6);
    expect(computePageSize(200)).toBe(8);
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

    h.keys.esc();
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
    h.keys.ctrlC();
    await expect(h.promise).rejects.toThrow('force closed');
    expect(h.input.listenerCount('keypress')).toBe(0);
  });

  it('toggles with Space and resolves the selection on Tab', async () => {
    const h = harness();
    h.keys.space();
    h.keys.down();
    h.keys.down();
    h.keys.space();
    h.keys.down();
    h.keys.space();
    h.keys.space(); // untoggle delta
    expect(h.lastFrame()).toContain('2 selected / 4 results');
    h.keys.tab();
    await expect(h.promise).resolves.toEqual(['alpha', 'gamma']);
  });

  it('does not select installed plugins (array or Set)', async () => {
    const h = harness(REGISTRY, new Set(['alpha']));
    h.keys.space();
    expect(h.lastFrame()).toContain('alpha installed');
    h.keys.tab();
    await expect(h.promise).resolves.toEqual([]);
  });

  it('filters as you type, including Korean and pasted chunks', async () => {
    const h = harness();
    h.type('프론트');
    expect(h.lastFrame()).toContain('⌕ 프론트');
    expect(h.lastFrame()).toContain('1 results');
    h.keys.space();
    h.keys.ctrlU();
    expect(h.lastFrame()).toContain('Search…');
    h.press('alp', {}); // pasted chunk
    expect(h.lastFrame()).toContain('⌕ alp');
    h.keys.space();
    h.keys.tab();
    await expect(h.promise).resolves.toEqual(['beta', 'alpha']);
  });

  it('ignores control characters, escape sequences and modified keys', async () => {
    const h = harness();
    h.press('\u001B[31m', {});
    h.press('\u0007', { name: 'g', ctrl: true });
    h.press('x', { name: 'x', meta: true });
    h.press(undefined, { name: 'f1' });
    expect(h.lastFrame()).toContain('Search…');
    h.keys.esc();
    await h.promise;
  });

  it('removes whole graphemes on Backspace', async () => {
    const h = harness();
    h.type('ga😀');
    h.keys.backspace();
    expect(h.lastFrame()).toMatch(/⌕ ga\s+│/);
    h.keys.backspace();
    h.keys.backspace();
    h.keys.backspace(); // extra backspace on empty query is a no-op
    expect(h.lastFrame()).toContain('Search…');
    h.keys.esc();
    await h.promise;
  });

  it('supports wrap-around, Home/End and PageUp/PageDown', async () => {
    const items = manyItems(20);
    const h = harness(items, [], { rows: 24 }); // pageSize 4
    h.keys.up(); // wraps to the last item
    h.keys.space();
    h.keys.home();
    h.keys.space();
    h.keys.pageDown(); // 0 -> 4
    h.keys.space();
    h.keys.end();
    h.keys.pageUp(); // 19 -> 15
    h.keys.space();
    h.keys.end();
    h.keys.down(); // wraps to the first item
    h.keys.down();
    h.keys.space();
    h.keys.tab();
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

    h.keys.enter();
    // Keys pressed while the detail view is open must not reach the list
    // (no second detail view, no toggles, no resolve).
    h.keys.enter();
    h.keys.space();
    h.keys.tab();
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
    h.keys.enter();
    await flush();
    answer('back');
    await flush();
    expect(h.input.listenerCount('keypress')).toBe(1);

    h.keys.tab();
    await expect(h.promise).resolves.toEqual(['alpha']);
  });

  it('offers "install selected" only when something is selected', async () => {
    const prompts = [];
    const h = harness(REGISTRY, ['alpha'], {
      promptAction: async (config) => { prompts.push(config); return 'back'; }
    });
    h.keys.enter();
    await flush();
    expect(prompts[0].choices.map((c) => c.value)).toEqual(['back']);
    h.keys.down();
    h.keys.space();
    h.keys.enter();
    await flush();
    expect(prompts[1].choices.map((c) => c.value)).toEqual(['toggle', 'install_single', 'install_selected', 'back']);
    h.keys.esc();
    await h.promise;
  });

  it('resolves [id] for "install this plugin immediately"', async () => {
    const h = harness(REGISTRY, [], { promptAction: async () => 'install_single' });
    h.keys.down();
    h.keys.enter();
    await expect(h.promise).resolves.toEqual(['beta']);
  });

  it('resolves the selection for "install all selected"', async () => {
    const h = harness(REGISTRY, [], { promptAction: async () => 'install_selected' });
    h.keys.space();
    h.keys.down();
    h.keys.space();
    h.keys.enter();
    await expect(h.promise).resolves.toEqual(['alpha', 'beta']);
  });

  it('returns to the list when the detail prompt is cancelled with Esc', async () => {
    const h = harness(REGISTRY, [], {
      promptAction: async () => { const e = new Error('aborted'); e.name = 'AbortPromptError'; throw e; }
    });
    h.keys.enter();
    await flush();
    expect(h.input.listenerCount('keypress')).toBe(1);
    h.keys.esc();
    await expect(h.promise).resolves.toBeNull();
  });

  it('rejects force closed on Ctrl+C inside the detail prompt', async () => {
    const h = harness(REGISTRY, [], {
      tty: true,
      promptAction: async () => { const e = new Error('closed'); e.name = 'ExitPromptError'; throw e; }
    });
    h.keys.enter();
    await expect(h.promise).rejects.toThrow('force closed');
    expect(h.input.listenerCount('keypress')).toBe(0);
    expect(h.input.setRawMode).toHaveBeenLastCalledWith(false);
  });

  it('re-renders on resize with a page size that fits the terminal', async () => {
    const h = harness(manyItems(30), [], { rows: 40, columns: 100 });
    const tall = h.lastFrame().split('\n').length;
    h.output.rows = 24;
    h.output.columns = 50;
    h.output.emit('resize');
    const frame = h.lastFrame();
    const lines = frame.split('\n');
    expect(lines.length).toBeLessThan(tall);
    expect(lines.length).toBeLessThan(24);
    for (const l of lines) expect(stringWidth(l)).toBeLessThanOrEqual(50);
    h.keys.esc();
    await h.promise;
    expect(h.output.listenerCount('resize')).toBe(0);
  });

  it('keeps every rendered line within the terminal width with wide text', async () => {
    const wide = [
      { id: 'w1', name: '한국어 이름 '.repeat(10), description: '日本語の説明 😀 '.repeat(20), category: 'frontend' },
      { id: 'w2', name: 'x'.repeat(200), description: 'y'.repeat(300), category: 'testing' }
    ];
    for (const columns of [40, 60, 80, 120]) {
      const h = harness(wide, [], { columns });
      h.type('한국어'.repeat(15));
      for (const l of h.lastFrame().split('\n')) expect(stringWidth(l)).toBeLessThanOrEqual(columns);
      h.keys.esc();
      await h.promise;
    }
  });

  it('keeps the search box borders aligned', async () => {
    const h = harness();
    h.type('데이터');
    const [, top, middle, bottom] = h.lastFrame().split('\n');
    expect(stringWidth(middle)).toBe(stringWidth(top));
    expect(stringWidth(bottom)).toBe(stringWidth(top));
    h.keys.esc();
    await h.promise;
  });

  it('erases exactly the previous frame before redrawing', async () => {
    const h = harness(REGISTRY, [], { rows: 30 });
    const firstFrame = h.lastFrame();
    h.keys.down();
    const last = h.output.writes[h.output.writes.length - 1];
    const up = Number((last.match(/^\r\u001B\[(\d+)A/) || [])[1]);
    expect(up).toBe(firstFrame.split('\n').length - 1);
    h.keys.esc();
    await h.promise;
  });
});
