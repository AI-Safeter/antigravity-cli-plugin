const chalk = require('chalk');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const Fuse = require('fuse.js');
const { select } = require('@inquirer/prompts');
const { runWithEscape, CLACK_THEME } = require('../utils/installer');
const { readSkillBody, getSkillMarkdownPath } = require('../core/skill-content');
const { CATEGORIES_PATH } = require('../core/paths');
const {
  stringWidth,
  truncate,
  truncateStart,
  padEnd,
  dropLastGrapheme,
  wrapText,
  getVisualRowCount,
  sanitizeTerminalInput,
  sanitizeQueryInput,
  toSingleLine
} = require('./text');

const V2_CYAN = chalk.hex('#22D3EE');
const V2_VIOLET = chalk.hex('#8B5CF6');
const CODE_COLOR = chalk.hex('#A5F3FC');

const CSI = '\u001B[';
const HIDE_CURSOR = `${CSI}?25l`;
const SHOW_CURSOR = `${CSI}?25h`;
const CLEAR_SCREEN = `${CSI}1;1H${CSI}0J`; // cursor home + clear down (what console.clear does)

const ITEM_HEIGHT = 3; // name row, description row, spacer
const MIN_PAGE_SIZE = 3;
const MAX_PAGE_SIZE = 8;
const DEFAULT_PAGE_SIZE = 5;
// Rows around the list: title, search box (3), spacer, "more above",
// "more below", blank, footer (≤2), plus one row of slack for the cursor line.
const DEFAULT_CHROME_ROWS = 11;
const DETAIL_MAX_LINES = 60;
// Category labels are shown on description rows only when the row is wide
// enough that the description keeps most of its room (consistent per screen).
const MIN_ROW_WIDTH_FOR_CATEGORY = 60;
const MAX_CATEGORY_WIDTH = 22;

const FOOTER_KEYS = [
  ['Type', 'search'],
  ['↑↓ PgUp/PgDn Home/End', 'move'],
  ['Space', 'toggle'],
  ['Enter', 'details'],
  ['Tab', 'install selected'],
  ['Ctrl+U', 'clear'],
  ['Esc', 'back']
];

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

let cachedCategoryLabels = null;

// Map of category id -> human label from categories.json. Never throws.
function loadCategoryLabels(filePath) {
  const useCache = !filePath;
  if (useCache && cachedCategoryLabels) return cachedCategoryLabels;
  const labels = new Map();
  try {
    const data = JSON.parse(fs.readFileSync(filePath || CATEGORIES_PATH, 'utf8'));
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.categories) ? data.categories : []);
    for (const c of list) {
      if (c && typeof c.id === 'string') labels.set(c.id, typeof c.label === 'string' ? c.label : c.id);
    }
  } catch (err) {
    // Missing or malformed categories.json: fall back to raw category ids.
  }
  if (useCache) cachedCategoryLabels = labels;
  return labels;
}

function toLabelMap(categoryLabels) {
  if (categoryLabels instanceof Map) return categoryLabels;
  if (categoryLabels && typeof categoryLabels === 'object') return new Map(Object.entries(categoryLabels));
  return new Map();
}

function getCategoryLabel(plugin, categoryLabels) {
  if (!plugin || !plugin.category) return '';
  const labels = toLabelMap(categoryLabels);
  return labels.get(plugin.category) || String(plugin.category);
}

// One Fuse index per prompt. Name matters most, then id, then description;
// the category label is a weak signal so "frontend" or "testing" still finds
// skills whose own text never says so.
function buildFuse(registry, categoryLabels) {
  const labels = toLabelMap(categoryLabels);
  return new Fuse(Array.isArray(registry) ? registry : [], {
    keys: [
      { name: 'name', weight: 0.45 },
      { name: 'id', weight: 0.3 },
      { name: 'description', weight: 0.2 },
      { name: 'categoryLabel', weight: 0.05, getFn: (p) => getCategoryLabel(p, labels) }
    ],
    // ignoreLocation scans whole descriptions, so a tighter threshold than
    // Fuse's 0.6 default keeps typo tolerance ("typscript") without matching
    // every long description that happens to contain a near-miss.
    threshold: 0.3,
    ignoreLocation: true,
    includeScore: true
  });
}

// Run a query against the shared Fuse index. Empty query -> the registry in
// its original order. Exact name/id matches, then name/id prefix matches, are
// pinned above purely fuzzy hits; otherwise Fuse's ranking is kept.
function searchRegistry(fuse, registry, query) {
  const q = typeof query === 'string' ? query.normalize('NFC').trim() : '';
  if (q === '') return Array.isArray(registry) ? registry : [];
  const needle = q.toLowerCase();
  const tier = (p) => {
    const name = String(p.name || '').toLowerCase();
    const id = String(p.id || '').toLowerCase();
    const leaf = id.split('--').pop();
    if (name === needle || id === needle || leaf === needle) return 0;
    if (name.startsWith(needle) || id.startsWith(needle) || leaf.startsWith(needle)) return 1;
    return 2;
  };
  return fuse.search(q)
    .map((r, i) => ({ item: r.item, tier: tier(r.item), i }))
    .sort((a, b) => (a.tier - b.tier) || (a.i - b.i))
    .map((r) => r.item);
}

// Items per page for a terminal `rows` tall, leaving room for the chrome.
function computePageSize(rows, chromeRows = DEFAULT_CHROME_ROWS) {
  if (!Number.isFinite(rows) || rows <= 0) return DEFAULT_PAGE_SIZE;
  const fit = Math.floor((rows - chromeRows) / ITEM_HEIGHT);
  return Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, fit));
}

// Visible slice [start, end) keeping the cursor roughly centred.
function computeWindow(cursor, count, pageSize) {
  const size = Math.max(1, pageSize | 0);
  if (!(count > 0)) return { start: 0, end: 0 };
  if (count <= size) return { start: 0, end: count };
  const c = Math.min(Math.max(0, cursor | 0), count - 1);
  let start = Math.max(0, c - Math.floor(size / 2));
  start = Math.min(start, count - size);
  return { start, end: start + size };
}

// Pack "Key action" hints into as few lines of at most `width` cells as possible.
function packFooter(keys, width) {
  const sep = ' • ';
  const lines = [];
  let current = [];
  let currentWidth = 0;
  for (const [k, a] of keys) {
    const itemWidth = stringWidth(`${k} ${a}`);
    const extra = current.length ? stringWidth(sep) : 0;
    if (current.length && currentWidth + extra + itemWidth > width) {
      lines.push(current);
      current = [];
      currentWidth = 0;
    }
    current.push([k, a]);
    currentWidth += (current.length > 1 ? stringWidth(sep) : 0) + itemWidth;
  }
  if (current.length) lines.push(current);
  return lines.map((items) => truncate(
    chalk.dim(items.map(([k, a]) => `${chalk.bold(k)} ${a}`).join(sep)),
    width
  ));
}

// Inline markdown on one already-wrapped line: `code` and **bold**.
function styleInline(line) {
  return line
    .replace(/`([^`]+)`/g, (_, code) => CODE_COLOR(code))
    .replace(/\*\*([^*]+)\*\*/g, (_, strong) => chalk.bold(strong));
}

// Lines of `text` wrapped to `width`, first line prefixed with `first` and the
// rest with `rest` (both plain strings of equal width).
function hanging(text, width, first, rest) {
  return wrapText(text, Math.max(1, width - stringWidth(first))).map((l, i) => (i === 0 ? first : rest) + l);
}

// Render a (sanitized) SKILL.md body into terminal lines no wider than
// `width` cells. Lightweight: headings, bullets, numbered lists, quotes, rules,
// fenced code (truncated, not wrapped) and inline `code` / **bold**.
function renderMarkdownLines(body, width) {
  const w = Math.max(10, width | 0);
  const out = [];
  let inCode = false;
  const pushBlank = () => {
    if (out.length > 0 && out[out.length - 1] !== '') out.push('');
  };

  for (const rawLine of String(body || '').split('\n')) {
    const trimmed = rawLine.trim();

    if (/^(```|~~~)/.test(trimmed)) {
      inCode = !inCode;
      continue;
    }

    if (inCode) {
      out.push('    ' + CODE_COLOR(truncate(rawLine.replace(/\s+$/, ''), w - 4)));
      continue;
    }

    if (trimmed === '') {
      pushBlank();
      continue;
    }

    let m;
    if ((m = trimmed.match(/^(#{1,6})\s+(.*)$/))) {
      pushBlank();
      const marker = '█ '.repeat(Math.min(3, m[1].length));
      for (const l of hanging(m[2].replace(/\s*#+\s*$/, ''), w, marker, ' '.repeat(stringWidth(marker)))) {
        out.push(V2_CYAN.bold(l));
      }
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed.replace(/\s+/g, ''))) {
      out.push(chalk.dim('─'.repeat(Math.min(w, 40))));
      continue;
    }

    const indent = ' '.repeat(Math.min(8, (rawLine.match(/^\s*/)[0] || '').length));

    if ((m = trimmed.match(/^[-*+]\s+(.*)$/))) {
      const lines = hanging(m[1], w - indent.length, '• ', '  ');
      lines.forEach((l, i) => {
        const text = styleInline(l.slice(2));
        out.push(indent + (i === 0 ? V2_VIOLET('•') + ' ' : '  ') + text);
      });
      continue;
    }

    if ((m = trimmed.match(/^(\d{1,3}[.)])\s+(.*)$/))) {
      const marker = m[1] + ' ';
      const lines = hanging(m[2], w - indent.length, marker, ' '.repeat(marker.length));
      lines.forEach((l, i) => {
        const text = styleInline(l.slice(marker.length));
        out.push(indent + (i === 0 ? V2_VIOLET(m[1]) + ' ' : ' '.repeat(marker.length)) + text);
      });
      continue;
    }

    if ((m = trimmed.match(/^>\s?(.*)$/))) {
      for (const l of wrapText(m[1], w - 2)) out.push(chalk.dim('│ ') + chalk.italic(styleInline(l)));
      continue;
    }

    if (trimmed.startsWith('|')) {
      out.push(chalk.gray(truncate(trimmed, w)));
      continue;
    }

    for (const l of wrapText(indent + trimmed, w)) out.push(styleInline(l));
  }

  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

// Full detail screen for one plugin, as lines (each fits `termWidth`).
function buildDetailLines(plugin, opts = {}) {
  const termWidth = opts.termWidth || 80;
  const boxWidth = Math.max(20, Math.min(80, termWidth - 4));
  const border = V2_VIOLET('━'.repeat(boxWidth));
  const maxLines = opts.maxLines || DETAIL_MAX_LINES;
  const valueWidth = boxWidth - 14;
  const field = (label, value) => ` ${chalk.bold(padEnd(label + ':', 12))} ${value}`;

  const p = plugin || {};
  const source = toSingleLine(p.source || 'local');
  const categoryLabel = toSingleLine(opts.categoryLabel || '');
  let status = chalk.gray('Not selected');
  if (opts.isInstalled) status = chalk.green('Installed');
  else if (opts.isSelected) status = V2_CYAN('Selected for install');

  const lines = [
    '',
    border,
    ` ${V2_CYAN.bold('PLUGIN DETAILED VIEW')}`,
    border,
    field('Name', truncate(toSingleLine(p.name || p.id || ''), valueWidth)),
    field('ID', truncate(toSingleLine(p.id || ''), valueWidth)),
    field('Category', categoryLabel ? truncate(categoryLabel, valueWidth) : chalk.gray('—')),
    field('Source', truncate(source === 'local' ? 'local (bundled)' : source, valueWidth)),
    field('Repository', p.repository ? truncate(toSingleLine(p.repository), valueWidth) : chalk.gray('—')),
    field('Status', status),
    border
  ];

  const contentWidth = boxWidth - 4;
  const body = typeof opts.body === 'string' ? sanitizeTerminalInput(opts.body).trim() : '';
  if (body) {
    lines.push(` ${chalk.bold('SKILL.md')}`);
    const rendered = renderMarkdownLines(body, contentWidth);
    const shown = rendered.length > maxLines ? rendered.slice(0, maxLines) : rendered;
    for (const l of shown) lines.push(l === '' ? '' : '  ' + l);
    if (rendered.length > shown.length) {
      const more = rendered.length - shown.length;
      lines.push('');
      lines.push('  ' + chalk.dim(`… ${more} more line${more === 1 ? '' : 's'}`));
      if (opts.skillPath) {
        const label = 'Full text: ';
        const shownPath = truncateStart(toSingleLine(opts.skillPath), Math.max(1, contentWidth - label.length));
        lines.push('  ' + chalk.dim(label + shownPath));
      } else {
        lines.push('  ' + chalk.dim('The full SKILL.md is available after install.'));
      }
    }
  } else {
    lines.push(` ${chalk.bold('Description:')}`);
    const desc = sanitizeTerminalInput(p.description || '').trim() || 'No description provided.';
    for (const l of wrapText(desc, contentWidth)) lines.push(l === '' ? '' : '  ' + chalk.gray(l));
    if (source !== 'local') {
      lines.push('');
      for (const l of wrapText('Full SKILL.md preview appears once this source is synced (Manage Skill Sources → Sync).', contentWidth)) {
        lines.push('  ' + chalk.dim(l));
      }
    }
  }
  lines.push(border);
  return lines;
}

// Shorten an absolute path under the home directory to ~/...
function tildify(filePath) {
  if (typeof filePath !== 'string' || !filePath) return filePath;
  const home = os.homedir();
  return home && filePath.startsWith(home + path.sep) ? '~' + filePath.slice(home.length) : filePath;
}

function isForceCloseError(err) {
  return Boolean(err && err.name === 'ExitPromptError');
}

async function defaultPromptAction(config) {
  return runWithEscape(select, { ...config, theme: CLACK_THEME });
}

// ---------------------------------------------------------------------------
// Interactive prompt
// ---------------------------------------------------------------------------

// Resolves with the selected ids (Tab, or an install action from the detail
// view), resolves null on Esc, rejects Error('force closed') on Ctrl+C.
//
// `options` is a test seam; production callers pass nothing:
//   input, output        streams (default process.stdin / process.stdout)
//   promptAction(config) detail-view action picker (default inquirer select)
//   readBody(plugin)     SKILL.md body reader (default readSkillBody)
//   skillPath(plugin)    path shown for truncated bodies
//   categoryLabels       Map id -> label (default categories.json)
function interactiveSearchCheckbox(registry, installedIds, options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const promptAction = options.promptAction || defaultPromptAction;
  const readBody = options.readBody || readSkillBody;
  const skillPathOf = options.skillPath || getSkillMarkdownPath;
  const labels = toLabelMap(options.categoryLabels || loadCategoryLabels());
  const items = Array.isArray(registry) ? registry.filter((p) => p && p.id) : [];
  const installed = new Set(installedIds || []);

  return new Promise((resolve, reject) => {
    const selectedIds = new Set();
    const fuse = buildFuse(items, labels);
    const wasRaw = Boolean(input.isRaw);

    let query = '';
    let results = items;
    let cursor = 0;
    let pageSize = DEFAULT_PAGE_SIZE;
    let lastRows = 0;
    // 'list' handles keys; 'detail' ignores them (the action picker owns the
    // keyboard); 'closed' after resolve/reject. One keypress listener is
    // attached for the whole lifetime, so none can ever be duplicated.
    let mode = 'list';

    const write = (s) => output.write(s);
    const setRaw = (on) => {
      if (input.isTTY && typeof input.setRawMode === 'function') input.setRawMode(on);
    };
    const restoreTerminal = () => {
      write(SHOW_CURSOR);
      setRaw(wasRaw);
    };
    const onExit = () => {
      if (mode !== 'closed') restoreTerminal();
    };
    const onResize = () => {
      if (mode !== 'list') return;
      // Reflow changes how the previous frame wrapped; repaint from the top.
      write(CLEAR_SCREEN);
      lastRows = 0;
      render();
    };

    function eraseSequence() {
      if (lastRows <= 0) return '';
      const up = lastRows - 1; // the cursor sits on the frame's last row
      return '\r' + (up > 0 ? `${CSI}${up}A` : '') + `${CSI}0J`;
    }

    function finish(err, value, { clearScreen = false } = {}) {
      if (mode === 'closed') return;
      mode = 'closed';
      process.removeListener('exit', onExit);
      input.removeListener('keypress', onKeypress);
      if (typeof output.removeListener === 'function') output.removeListener('resize', onResize);
      write(clearScreen ? CLEAR_SCREEN : eraseSequence());
      lastRows = 0;
      restoreTerminal();
      if (typeof input.pause === 'function') input.pause();
      if (err) reject(err);
      else resolve(value);
    }

    function updateResults() {
      results = searchRegistry(fuse, items, query);
      cursor = 0; // best match first whenever the query changes
    }

    function toggle(p) {
      if (!p || installed.has(p.id)) return false;
      if (selectedIds.has(p.id)) selectedIds.delete(p.id);
      else selectedIds.add(p.id);
      return true;
    }

    function renderItem(lines, p, isHovered, boxWidth) {
      const isInstalled = installed.has(p.id);
      const isSelected = selectedIds.has(p.id);

      let prefix = chalk.gray('○');
      if (isInstalled) prefix = chalk.green('✔');
      else if (isSelected) prefix = V2_CYAN('●');

      const tag = isInstalled ? ' installed' : '';
      const name = truncate(toSingleLine(p.name || p.id), Math.max(1, boxWidth - 6 - tag.length));
      let nameStr;
      if (isHovered) nameStr = isSelected ? chalk.bold.hex('#22D3EE')(name) : chalk.bold.white(name);
      else if (isInstalled) nameStr = chalk.gray(name);
      else if (isSelected) nameStr = V2_CYAN(name);
      else nameStr = chalk.white(name);

      const hoverMarker = isHovered ? V2_VIOLET('❯ ') : '  ';
      lines.push(`  ${hoverMarker}${prefix} ${nameStr}${tag ? chalk.dim(tag) : ''}`);

      const descBudget = Math.max(1, boxWidth - 6);
      const desc = toSingleLine(p.description || '');
      const label = truncate(toSingleLine(getCategoryLabel(p, labels)), MAX_CATEGORY_WIDTH);
      const labelWidth = stringWidth(label);
      if (label && descBudget >= MIN_ROW_WIDTH_FOR_CATEGORY) {
        const shortDesc = truncate(desc, descBudget - labelWidth - 2);
        const gap = descBudget - stringWidth(shortDesc) - labelWidth;
        lines.push(`      ${chalk.gray(shortDesc)}${' '.repeat(gap)}${chalk.dim(label)}`);
      } else {
        lines.push(`      ${chalk.gray(truncate(desc, descBudget))}`);
      }
      lines.push('');
    }

    function render() {
      if (mode !== 'list') return;
      const termWidth = output.columns || 80;
      const boxWidth = Math.max(20, Math.min(100, termWidth - 4));

      const footer = packFooter(FOOTER_KEYS, boxWidth - 2).map((l) => `  ${l}`);
      pageSize = computePageSize(output.rows, DEFAULT_CHROME_ROWS - 2 + footer.length);
      const lines = [];

      const count = results.length;
      const title = `  ${V2_VIOLET('◆')}  ${chalk.white.bold('Discover plugins')}`;
      const counts = chalk.dim(` (${selectedIds.size} selected / ${count} results)`);
      lines.push(stringWidth(title + counts) <= boxWidth ? title + counts : truncate(title + chalk.dim(` (${selectedIds.size}/${count})`), boxWidth));

      // Search box: `  │ ⌕ <query><pad>│`, exactly as wide as its borders.
      const inner = boxWidth - 4;
      const textArea = Math.max(1, inner - 4);
      const shownQuery = truncateStart(query, textArea);
      const searchContent = query ? V2_CYAN(shownQuery) : chalk.gray(truncate('Search…', textArea));
      const pad = Math.max(0, inner - 3 - stringWidth(query ? shownQuery : truncate('Search…', textArea)));
      lines.push(V2_VIOLET(`  ╭${'─'.repeat(inner)}╮`));
      lines.push(`  ${V2_VIOLET('│')} ⌕ ${searchContent}${' '.repeat(pad)}${V2_VIOLET('│')}`);
      lines.push(V2_VIOLET(`  ╰${'─'.repeat(inner)}╯`));
      lines.push('');

      if (count === 0) {
        lines.push('');
        lines.push(`     ${chalk.yellow('No matching plugins found.')}`);
        for (let i = 1; i < pageSize * ITEM_HEIGHT; i++) lines.push('');
        lines.push('');
      } else {
        if (cursor >= count) cursor = count - 1;
        const { start, end } = computeWindow(cursor, count, pageSize);
        lines.push(start > 0 ? `   ${chalk.gray('↑ more above')}` : '');
        for (let i = start; i < end; i++) renderItem(lines, results[i], i === cursor, boxWidth);
        for (let i = end - start; i < pageSize; i++) lines.push('', '', '');
        lines.push(end < count ? `   ${chalk.gray('↓ more below')}` : '');
      }

      lines.push('');
      lines.push(...footer);

      const frame = lines.join('\n');
      write(eraseSequence() + frame);
      lastRows = getVisualRowCount(frame, termWidth);
    }

    async function openDetail(p) {
      mode = 'detail';
      let action = 'back';
      try {
        const isInstalled = installed.has(p.id);
        const isSelected = selectedIds.has(p.id);
        let body = null;
        let skillPath = null;
        try {
          body = readBody(p);
          if (body) skillPath = tildify(skillPathOf(p));
        } catch (err) {
          body = null;
        }

        write(CLEAR_SCREEN);
        lastRows = 0;
        write(SHOW_CURSOR);
        const detail = buildDetailLines(p, {
          termWidth: output.columns || 80,
          body,
          skillPath,
          isInstalled,
          isSelected,
          categoryLabel: getCategoryLabel(p, labels)
        });
        write(detail.join('\n') + '\n\n');

        const choices = [];
        if (!isInstalled) {
          choices.push({
            name: isSelected ? '○ Deselect this plugin' : '● Select this plugin for installation',
            value: 'toggle'
          });
          choices.push({ name: '📥 Install this plugin immediately', value: 'install_single' });
        }
        if (selectedIds.size > 0) {
          choices.push({
            name: `📥 Install all ${selectedIds.size} selected plugin${selectedIds.size === 1 ? '' : 's'}`,
            value: 'install_selected'
          });
        }
        choices.push({ name: '⬅️ Go back to search', value: 'back' });

        try {
          action = await promptAction({ message: 'Select action:', choices });
        } catch (err) {
          if (isForceCloseError(err)) {
            finish(new Error('force closed'), undefined, { clearScreen: true });
            return;
          }
          action = 'back'; // Esc or any prompt failure returns to the list
        }
      } catch (err) {
        action = 'back';
      }

      if (mode !== 'detail') return;

      // The action picker may have left raw mode / paused input.
      setRaw(true);
      if (typeof input.resume === 'function') input.resume();
      write(HIDE_CURSOR);

      if (action === 'install_single') {
        finish(null, [p.id], { clearScreen: true });
        return;
      }
      if (action === 'install_selected') {
        finish(null, Array.from(selectedIds), { clearScreen: true });
        return;
      }
      if (action === 'toggle') toggle(p);

      mode = 'list';
      write(CLEAR_SCREEN);
      lastRows = 0;
      render();
    }

    function handleKey(str, key) {
      const name = key.name;

      if (key.ctrl && name === 'c') {
        finish(new Error('force closed'));
        return;
      }
      if (name === 'escape') {
        finish(null, null);
        return;
      }
      if (name === 'tab') {
        finish(null, Array.from(selectedIds));
        return;
      }
      if (name === 'return' || name === 'enter') {
        const p = results[cursor];
        if (p) openDetail(p);
        return;
      }

      const count = results.length;
      const move = (next) => {
        if (count === 0) return;
        cursor = next;
        render();
      };

      switch (name) {
        case 'up': return move((cursor - 1 + count) % count);
        case 'down': return move((cursor + 1) % count);
        case 'pageup': return move(Math.max(0, cursor - pageSize));
        case 'pagedown': return move(Math.min(count - 1, cursor + pageSize));
        case 'home': return move(0);
        case 'end': return move(count - 1);
        case 'space':
          if (toggle(results[cursor])) render();
          return;
        case 'backspace':
          if (query) {
            query = dropLastGrapheme(query);
            updateResults();
            render();
          }
          return;
        default:
          break;
      }

      if (key.ctrl && name === 'u') {
        if (query) {
          query = '';
          updateResults();
          render();
        }
        return;
      }

      if (key.ctrl || key.meta) return;

      const typed = sanitizeQueryInput(str);
      if (typed) {
        query += typed;
        updateResults();
        render();
      }
    }

    function onKeypress(str, key) {
      if (mode !== 'list') return;
      try {
        handleKey(str, key || {});
      } catch (err) {
        finish(err);
      }
    }

    try {
      setRaw(true);
      if (typeof input.resume === 'function') input.resume();
      readline.emitKeypressEvents(input);
      process.once('exit', onExit);
      input.on('keypress', onKeypress);
      if (typeof output.on === 'function') output.on('resize', onResize);

      write(HIDE_CURSOR);
      write(CLEAR_SCREEN);
      render();
    } catch (err) {
      finish(err);
    }
  });
}

module.exports = {
  interactiveSearchCheckbox,
  // pure helpers
  buildFuse,
  searchRegistry,
  computeWindow,
  computePageSize,
  loadCategoryLabels,
  getCategoryLabel,
  renderMarkdownLines,
  buildDetailLines,
  packFooter,
  // re-exported text helpers
  stringWidth,
  truncate,
  wrapText,
  getVisualRowCount,
  sanitizeTerminalInput,
  sanitizeQueryInput
};
