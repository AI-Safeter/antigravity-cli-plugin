const chalk = require('chalk');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { select } = require('@inquirer/prompts');
const { runWithEscape, CLACK_THEME } = require('../utils/installer');
const { readSkillBody, getSkillMarkdownPath } = require('../core/skill-content');
const {
  loadCategoryLabels,
  toLabelMap,
  getCategoryLabel,
  createSearcher
} = require('../core/search');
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
  toSingleLine,
  clampLength
} = require('./text');

const V2_CYAN = chalk.hex('#22D3EE');
const V2_VIOLET = chalk.hex('#8B5CF6');
const CODE_COLOR = chalk.hex('#A5F3FC');

const CSI = '\u001B[';
const HIDE_CURSOR = `${CSI}?25l`;
const SHOW_CURSOR = `${CSI}?25h`;
const CLEAR_SCREEN = `${CSI}1;1H${CSI}0J`; // cursor home + clear down (what console.clear does)

const MAX_PAGE_SIZE = 8;
const DEFAULT_PAGE_SIZE = 5;
// Layouts, from roomiest to tightest (see computeLayout / render):
//   full     title, search box (3), spacer, "more above", items of 3 rows
//            (name, description, spacer), "more below", spacer, footer (1-2+)
//   compact  title, search box (3), "more above", items of 2 rows,
//            "more below", one footer line
//   minimal  one query line, items of 1 row, one footer line (rows >= 6)
const FULL_CHROME_ROWS = 8; // plus the footer lines
const COMPACT_CHROME_ROWS = 7;
const MIN_ITEMS_PER_PAGE = 3;
const MIN_ROWS_FOR_MINIMAL_FOOTER = 6;
// The one-line layout keeps this much of the query (or all of a shorter one)
// visible before it shows the selection / position status.
const MIN_QUERY_ROOM = 12;
const DETAIL_MAX_LINES = 60;
// Detail layouts, from roomiest to tightest (see detailLayout):
//   full     title border, 6 fields, section border, body, "more lines"
//            hint, closing border; used while at least DETAIL_MIN_LINES of
//            body fit (exactly what an 80x24 terminal leaves with the
//            largest action picker)
//   compact  title border, Name/ID/Status, section border, body (1+), hint
//   minimal  Name/ID/Status, body (0-2), hint; on the tiniest terminals only
//            as many of the three fields as fit
const DETAIL_MIN_LINES = 7;
const DETAIL_CHROME_ROWS = 10;
const DETAIL_COMPACT_CHROME_ROWS = 6;
const DETAIL_MINIMAL_CHROME_ROWS = 4;
const DETAIL_LABEL_WIDTH = 12;
// Below this box width field labels are not padded into a column.
const MIN_BOX_WIDTH_FOR_LABEL_COLUMN = 40;
const ACTION_MESSAGE = 'Select action:';
// Shorter action labels below this terminal width, so the picker does not wrap.
const MIN_WIDTH_FOR_LONG_ACTIONS = 44;
// Untrusted SKILL.md bodies are cut before sanitizing and rendering.
const MAX_PREVIEW_BODY = 200 * 1024;
const MAX_PREVIEW_DESCRIPTION = 20000;
const MAX_QUERY_LENGTH = 200;
const NAVIGATION_KEYS = new Set(['up', 'down', 'pageup', 'pagedown', 'home', 'end']);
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

// One-line footer for short terminals, most important first.
const COMPACT_FOOTER_KEYS = [
  ['Space', 'toggle'],
  ['Enter', 'details'],
  ['Tab', 'install'],
  ['Esc', 'back'],
  ['↑↓', 'move'],
  ['Ctrl+U', 'clear']
];

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

// Layout for a terminal `rows` tall whose full footer takes `footerLines`
// rows: the roomiest one that shows at least MIN_ITEMS_PER_PAGE items, else
// one query line plus as many one-row items as fit. The frame never has more
// lines than `rows` (unknown height: full layout, DEFAULT_PAGE_SIZE items).
function computeLayout(rows, footerLines = 2) {
  if (!Number.isFinite(rows) || rows <= 0) {
    return { kind: 'full', pageSize: DEFAULT_PAGE_SIZE, itemRows: 3, footer: true };
  }
  const r = Math.floor(rows);
  const full = Math.floor((r - FULL_CHROME_ROWS - footerLines) / 3);
  if (full >= MIN_ITEMS_PER_PAGE) {
    return { kind: 'full', pageSize: Math.min(MAX_PAGE_SIZE, full), itemRows: 3, footer: true };
  }
  const compact = Math.floor((r - COMPACT_CHROME_ROWS) / 2);
  if (compact >= MIN_ITEMS_PER_PAGE) {
    return { kind: 'compact', pageSize: Math.min(MAX_PAGE_SIZE, compact), itemRows: 2, footer: true };
  }
  const footer = r >= MIN_ROWS_FOR_MINIMAL_FOOTER;
  return { kind: 'minimal', pageSize: Math.max(0, r - 1 - (footer ? 1 : 0)), itemRows: 1, footer };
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

// As many "Key action" hints as fit on one line of `width` cells, in order.
function footerLine(keys, width) {
  const sep = ' • ';
  const fitted = [];
  let used = 0;
  for (const [k, a] of keys) {
    const w = stringWidth(`${k} ${a}`) + (fitted.length ? sep.length : 0);
    if (used + w > width) break;
    fitted.push([k, a]);
    used += w;
  }
  if (fitted.length === 0) return '';
  return chalk.dim(fitted.map(([k, a]) => `${chalk.bold(k)} ${a}`).join(sep));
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

// Detail layout for a `rows`-tall terminal leaving `reservedRows` for what
// follows (the action picker): { kind, bodyLines, maxRows }. The header and
// body never need more than rows - reservedRows rows (unknown height: full
// layout, DETAIL_MAX_LINES body lines); `maxRows` caps the tiniest case.
function detailLayout(rows, reservedRows = 0) {
  if (!Number.isFinite(rows) || rows <= 0) return { kind: 'full', bodyLines: DETAIL_MAX_LINES, maxRows: Infinity };
  const room = Math.floor(rows) - Math.max(0, reservedRows | 0);
  if (room >= DETAIL_CHROME_ROWS + DETAIL_MIN_LINES) {
    return { kind: 'full', bodyLines: Math.min(DETAIL_MAX_LINES, room - DETAIL_CHROME_ROWS), maxRows: room };
  }
  if (room > DETAIL_COMPACT_CHROME_ROWS) {
    return { kind: 'compact', bodyLines: room - DETAIL_COMPACT_CHROME_ROWS, maxRows: room };
  }
  return { kind: 'minimal', bodyLines: Math.max(0, room - DETAIL_MINIMAL_CHROME_ROWS), maxRows: Math.max(0, room) };
}

// Body lines that fit on a `rows`-tall terminal under the detail header,
// leaving `reservedRows` for the action picker (0 when only the header fits).
function detailBodyLines(rows, reservedRows = 0) {
  return detailLayout(rows, reservedRows).bodyLines;
}

// Action picker choices; short labels on narrow terminals.
function detailActions({ isInstalled, isSelected, selectedCount, termWidth }) {
  const long = !(termWidth > 0) || termWidth >= MIN_WIDTH_FOR_LONG_ACTIONS;
  const choices = [];
  if (!isInstalled) {
    choices.push({
      name: isSelected
        ? (long ? '○ Deselect this plugin' : '○ Deselect')
        : (long ? '● Select this plugin for installation' : '● Select'),
      value: 'toggle'
    });
    choices.push({ name: long ? '📥 Install this plugin immediately' : '📥 Install now', value: 'install_single' });
  }
  if (selectedCount > 0) {
    const plural = selectedCount === 1 ? '' : 's';
    choices.push({
      name: long ? `📥 Install all ${selectedCount} selected plugin${plural}` : `📥 Install ${selectedCount} selected`,
      value: 'install_selected'
    });
  }
  choices.push({ name: long ? '⬅️ Go back to search' : '⬅️ Back', value: 'back' });
  return choices;
}

// The action picker's last line (@inquirer/select's key help).
const PICKER_HELP_LINE = '↑↓ navigate • ⏎ select';

// Rows the action picker (@inquirer/select) takes on a `termWidth`-wide
// terminal: message line, one line per choice, a blank line and the key help
// line, each wrapped to the width. Never fewer than it really takes (a few
// more on very narrow terminals, where the wrapping differs slightly).
function pickerRows(choices, termWidth) {
  const width = termWidth > 0 ? Math.floor(termWidth) : 80;
  const rowsOf = (text) => Math.max(wrapText(text, width).length, Math.ceil(stringWidth(text) / width));
  let rows = rowsOf(`◆  ${ACTION_MESSAGE}`) + 1 + rowsOf(PICKER_HELP_LINE);
  for (const c of choices) rows += rowsOf(`❯  ${c.name}`);
  // @inquirer/core's screen manager adds a blank line under the last line
  // when that line's length (UTF-16 units, before wrapping) is a multiple of
  // the width, so the cursor does not sit in the last column (22 or 11 cols).
  if (PICKER_HELP_LINE.length % width === 0) rows += 1;
  return rows;
}

// `━━ LABEL ━━━━…` border, `width` cells wide.
function labelledBorder(label, width) {
  const text = truncate(label, Math.max(1, width - 4));
  return V2_VIOLET('━━ ') + V2_CYAN.bold(text) + V2_VIOLET(' ' + '━'.repeat(Math.max(0, width - 4 - stringWidth(text))));
}

// Detail screen for one plugin, as lines (each narrower than `termWidth`).
// The body is capped to opts.maxLines, else to what fits in opts.rows with
// opts.reservedRows left free (see detailLayout), with a "… N more lines"
// hint, so the header is still on screen when the action picker appears.
function buildDetailLines(plugin, opts = {}) {
  const termWidth = opts.termWidth > 0 ? Math.floor(opts.termWidth) : 80;
  const boxWidth = Math.max(1, Math.min(20, termWidth - 1), Math.min(80, termWidth - 4));
  const layout = opts.maxLines
    ? { kind: 'full', bodyLines: Math.max(1, opts.maxLines), maxRows: Infinity }
    : detailLayout(opts.rows, opts.reservedRows);
  const labelColumn = boxWidth >= MIN_BOX_WIDTH_FOR_LABEL_COLUMN;
  const border = V2_VIOLET('━'.repeat(boxWidth));
  // ` Label:      value`, the value cut to what is left of the box.
  const field = (label, value) => {
    const text = label + ':';
    const width = labelColumn ? Math.max(DETAIL_LABEL_WIDTH, stringWidth(text)) : stringWidth(text);
    const room = boxWidth - 2 - width;
    if (room < 1) return ' ' + chalk.bold(truncate(text, boxWidth - 1));
    return ` ${chalk.bold(padEnd(text, width))} ${truncate(value, room)}`;
  };

  const p = plugin || {};
  const source = toSingleLine(p.source || 'local');
  const categoryLabel = toSingleLine(opts.categoryLabel || '');
  let status = chalk.gray('Not selected');
  if (opts.isInstalled) status = chalk.green('Installed');
  else if (opts.isSelected) status = V2_CYAN('Selected for install');

  const name = field('Name', toSingleLine(p.name || p.id || ''));
  const id = field('ID', toSingleLine(p.id || ''));
  const statusLine = field('Status', status);
  const lines = [];
  if (layout.kind === 'full') {
    lines.push(
      labelledBorder('PLUGIN DETAILED VIEW', boxWidth),
      name,
      id,
      field('Category', categoryLabel || chalk.gray('—')),
      field('Source', source === 'local' ? 'local (bundled)' : source),
      field('Repository', p.repository ? toSingleLine(p.repository) : chalk.gray('—')),
      statusLine
    );
  } else if (layout.kind === 'compact') {
    lines.push(labelledBorder('PLUGIN DETAILED VIEW', boxWidth), name, id, statusLine);
  } else {
    lines.push(name, id, statusLine);
    if (layout.maxRows < DETAIL_MINIMAL_CHROME_ROWS) return lines.slice(0, layout.maxRows);
  }

  const contentWidth = Math.max(1, boxWidth - 4);
  // Up to `budget` lines, then one `… N more lines · <hint>` line (or the
  // last line itself, when that is the only one left); a path in the hint
  // keeps its end (the file name) when it has to be shortened.
  const pushCapped = (rendered, budget, hint) => {
    const shown = rendered.length > budget + 1 ? rendered.slice(0, Math.max(0, budget)) : rendered;
    for (const l of shown) lines.push(l === '' ? '' : '  ' + l);
    if (rendered.length > shown.length) {
      const more = rendered.length - shown.length;
      let text = `… ${more} more line${more === 1 ? '' : 's'}`;
      if (hint) {
        const room = contentWidth - stringWidth(text) - 3 - stringWidth(hint.label);
        if (!hint.path) text += ' · ' + hint.label;
        else if (room >= 8) text += ' · ' + hint.label + truncateStart(hint.path, room);
      }
      lines.push('  ' + chalk.dim(truncate(text, contentWidth)));
    }
  };

  const budget = layout.bodyLines;
  const section = (label) => {
    if (layout.kind !== 'minimal') lines.push(labelledBorder(label, boxWidth));
  };
  const body = typeof opts.body === 'string'
    ? sanitizeTerminalInput(clampLength(opts.body, MAX_PREVIEW_BODY)).trim()
    : '';
  if (body) {
    section('SKILL.md');
    const hint = opts.skillPath
      ? { label: 'full text: ', path: toSingleLine(opts.skillPath) }
      : { label: 'full SKILL.md after install' };
    pushCapped(renderMarkdownLines(body, contentWidth), budget, hint);
  } else {
    section('DESCRIPTION');
    const desc = sanitizeTerminalInput(clampLength(p.description || '', MAX_PREVIEW_DESCRIPTION)).trim() ||
      'No description provided.';
    const descLines = wrapText(desc, contentWidth).map((l) => (l === '' ? '' : chalk.gray(l)));
    let syncHint = source !== 'local'
      ? wrapText('Full SKILL.md preview appears once this source is synced (Manage Skill Sources → Sync).', contentWidth)
      : [];
    // The full layout keeps the hint below at least one description line,
    // shorter ones only when the whole description fits too.
    const descRows = layout.kind === 'full' ? 1 : descLines.length;
    if (descRows + 1 + syncHint.length > budget) syncHint = [];
    const descBudget = budget - (syncHint.length ? syncHint.length + 1 : 0);
    pushCapped(descLines, descBudget, null);
    if (syncHint.length) {
      lines.push('');
      for (const l of syncHint) lines.push('  ' + chalk.dim(l));
    }
  }
  if (layout.kind === 'full') lines.push(border);
  // Markdown keeps a minimum width; nothing may wrap on a narrow terminal.
  return lines.map((l) => (stringWidth(l) > boxWidth ? truncate(l, boxWidth) : l));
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
    const searcher = createSearcher(items, { categoryLabels: labels });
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
    // Keypresses are queued and handled together on the next turn of the
    // event loop. readline emits a paste (or an IME commit, or type-ahead
    // over a slow link) as one keypress per character within a single tick,
    // so a batch with printable keys is text: its spaces and line breaks
    // never toggle or open anything, Backspace and Ctrl+U still edit it in
    // order, Ctrl+C and Esc still close, and the whole burst costs one search
    // and one render.
    let queue = [];
    let drainHandle = null;
    // Sanitized name / description / category label per plugin.
    const displayCache = new Map();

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
      queue = [];
      if (drainHandle) {
        clearImmediate(drainHandle);
        drainHandle = null;
      }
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
      results = searcher.search(query);
      cursor = 0; // best match first whenever the query changes
    }

    function toggle(p) {
      if (!p || installed.has(p.id)) return false;
      if (selectedIds.has(p.id)) selectedIds.delete(p.id);
      else selectedIds.add(p.id);
      return true;
    }

    function display(p) {
      let d = displayCache.get(p);
      if (!d) {
        d = {
          name: toSingleLine(p.name || p.id),
          desc: toSingleLine(p.description || ''),
          label: truncate(toSingleLine(getCategoryLabel(p, labels)), MAX_CATEGORY_WIDTH)
        };
        displayCache.set(p, d);
      }
      return d;
    }

    // Status marker and styled name of one item.
    function itemHead(p, isHovered, nameWidth) {
      const isInstalled = installed.has(p.id);
      const isSelected = selectedIds.has(p.id);

      let prefix = chalk.gray('○');
      if (isInstalled) prefix = chalk.green('✔');
      else if (isSelected) prefix = V2_CYAN('●');

      const tag = isInstalled ? ' installed' : '';
      const name = truncate(display(p).name, Math.max(1, nameWidth - tag.length));
      let nameStr;
      if (isHovered) nameStr = isSelected ? chalk.bold.hex('#22D3EE')(name) : chalk.bold.white(name);
      else if (isInstalled) nameStr = chalk.gray(name);
      else if (isSelected) nameStr = V2_CYAN(name);
      else nameStr = chalk.white(name);

      const hoverMarker = isHovered ? V2_VIOLET('❯ ') : '  ';
      return { text: `${hoverMarker}${prefix} ${nameStr}${tag ? chalk.dim(tag) : ''}`, width: 4 + stringWidth(name) + tag.length };
    }

    // One item as `itemRows` lines: 3 = name, description, spacer; 2 = name,
    // description; 1 = name and as much description as fits.
    function renderItem(lines, p, isHovered, boxWidth, itemRows) {
      const { desc, label } = display(p);
      if (itemRows === 1) {
        const head = itemHead(p, isHovered, Math.max(1, boxWidth - 6));
        const room = boxWidth - 2 - head.width - 2;
        const tail = desc && room >= 8 ? '  ' + chalk.gray(truncate(desc, room)) : '';
        lines.push(`  ${head.text}${tail}`);
        return;
      }

      lines.push(`  ${itemHead(p, isHovered, Math.max(1, boxWidth - 6)).text}`);
      const descBudget = Math.max(1, boxWidth - 6);
      const labelWidth = stringWidth(label);
      if (label && descBudget >= MIN_ROW_WIDTH_FOR_CATEGORY) {
        const shortDesc = truncate(desc, descBudget - labelWidth - 2);
        const gap = descBudget - stringWidth(shortDesc) - labelWidth;
        lines.push(`      ${chalk.gray(shortDesc)}${' '.repeat(gap)}${chalk.dim(label)}`);
      } else {
        lines.push(`      ${chalk.gray(truncate(desc, descBudget))}`);
      }
      if (itemRows === 3) lines.push('');
    }

    function render() {
      if (mode !== 'list') return;
      const termWidth = output.columns || 80;
      const boxWidth = Math.max(20, Math.min(100, termWidth - 4));

      const fullFooter = packFooter(FOOTER_KEYS, boxWidth - 2);
      const layout = computeLayout(output.rows, fullFooter.length);
      pageSize = layout.pageSize;
      const lines = [];
      const count = results.length;
      if (cursor >= count) cursor = Math.max(0, count - 1);
      const { start, end } = pageSize > 0 ? computeWindow(cursor, count, pageSize) : { start: 0, end: 0 };
      const placeholder = 'Search…';

      if (layout.kind === 'minimal') {
        // `◆ ⌕ query            2 sel · 3/15`. The query comes first: the
        // status is shortened, then dropped, before the query is cut.
        const width = Math.min(boxWidth, termWidth);
        const position = count ? `${cursor + 1}/${count}` : '0';
        const wanted = Math.min(stringWidth(query || placeholder), MIN_QUERY_ROOM);
        const statusText = [`${selectedIds.size} sel · ${position}`, position]
          .find((st) => width - 4 - stringWidth(st) - 2 >= wanted) || '';
        const room = Math.max(1, width - 4 - (statusText ? stringWidth(statusText) + 2 : 0));
        const shown = query ? truncateStart(query, room) : truncate(placeholder, room);
        const pad = Math.max(0, room - stringWidth(shown));
        lines.push(`${V2_VIOLET('◆')} ⌕ ${query ? V2_CYAN(shown) : chalk.gray(shown)}${' '.repeat(pad)}${statusText ? '  ' + chalk.dim(statusText) : ''}`);
        if (count === 0 && pageSize > 0) lines.push(`  ${chalk.yellow(truncate('No matching plugins found.', width - 2))}`);
        for (let i = start; i < end; i++) renderItem(lines, results[i], i === cursor, boxWidth, 1);
        while (lines.length < 1 + pageSize) lines.push('');
        if (layout.footer) lines.push(`  ${footerLine(COMPACT_FOOTER_KEYS, boxWidth - 2)}`);
      } else {
        const title = `  ${V2_VIOLET('◆')}  ${chalk.white.bold('Discover plugins')}`;
        const counts = chalk.dim(` (${selectedIds.size} selected / ${count} results)`);
        lines.push(stringWidth(title + counts) <= boxWidth ? title + counts : truncate(title + chalk.dim(` (${selectedIds.size}/${count})`), boxWidth));

        // Search box: `  │ ⌕ <query><pad>│`, exactly as wide as its borders.
        const inner = boxWidth - 4;
        const textArea = Math.max(1, inner - 4);
        const shownQuery = query ? truncateStart(query, textArea) : truncate(placeholder, textArea);
        const searchContent = query ? V2_CYAN(shownQuery) : chalk.gray(shownQuery);
        const pad = Math.max(0, inner - 3 - stringWidth(shownQuery));
        lines.push(V2_VIOLET(`  ╭${'─'.repeat(inner)}╮`));
        lines.push(`  ${V2_VIOLET('│')} ⌕ ${searchContent}${' '.repeat(pad)}${V2_VIOLET('│')}`);
        lines.push(V2_VIOLET(`  ╰${'─'.repeat(inner)}╯`));
        if (layout.kind === 'full') lines.push('');

        const listRows = pageSize * layout.itemRows;
        const listStart = lines.length;
        if (count === 0) {
          lines.push('');
          lines.push(`     ${chalk.yellow(truncate('No matching plugins found.', Math.max(1, Math.min(boxWidth, termWidth) - 5)))}`);
        } else {
          lines.push(start > 0 ? `   ${chalk.gray('↑ more above')}` : '');
          for (let i = start; i < end; i++) renderItem(lines, results[i], i === cursor, boxWidth, layout.itemRows);
        }
        while (lines.length < listStart + 1 + listRows) lines.push('');
        lines.push(count > 0 && end < count ? `   ${chalk.gray('↓ more below')}` : '');

        if (layout.kind === 'full') {
          lines.push('');
          lines.push(...fullFooter.map((l) => `  ${l}`));
        } else {
          lines.push(`  ${footerLine(COMPACT_FOOTER_KEYS, boxWidth - 2)}`);
        }
      }

      // Below ~24 columns the box is wider than the terminal; cut lines so
      // none wraps and the frame keeps exactly one row per line.
      const frame = lines.map((l) => (stringWidth(l) > termWidth ? truncate(l, termWidth) : l)).join('\n');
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

        const termWidth = output.columns || 80;
        const choices = detailActions({ isInstalled, isSelected, selectedCount: selectedIds.size, termWidth });

        write(CLEAR_SCREEN);
        lastRows = 0;
        write(SHOW_CURSOR);
        const detail = buildDetailLines(p, {
          termWidth,
          rows: output.rows,
          reservedRows: pickerRows(choices, termWidth),
          body,
          skillPath,
          isInstalled,
          isSelected,
          categoryLabel: getCategoryLabel(p, labels)
        });
        if (detail.length) write(detail.join('\n') + '\n');

        try {
          action = await promptAction({ message: ACTION_MESSAGE, choices });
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

    function backspace(state) {
      if (!query) return;
      query = dropLastGrapheme(query);
      state.queryChanged = true;
    }

    function clearQuery(state) {
      if (!query) return;
      query = '';
      state.queryChanged = true;
    }

    // Typed or pasted text, in order: Backspace (DEL or BS) and Ctrl+U edit
    // the query wherever they occur, so type-ahead such as "reacy⌫t" arriving
    // in one read still reads "react" (real pastes never contain them).
    function typeText(str, state) {
      for (const part of str.split(/([\u007F\b\u0015])/)) {
        if (part === '\u007F' || part === '\b') backspace(state);
        else if (part === '\u0015') clearQuery(state);
        else if (part) appendText(part, state);
      }
    }

    // Append typed or pasted text to the query. Line breaks and tabs separate
    // words; escape sequences and other control characters are dropped.
    function appendText(str, state) {
      if (query.length >= MAX_QUERY_LENGTH) return;
      const words = clampLength(str, MAX_QUERY_LENGTH * 4).replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/g, ' ');
      const text = sanitizeQueryInput(words);
      if (!text) return;
      const next = clampLength((query + text).replace(/\s+/g, ' ').replace(/^ /, ''), MAX_QUERY_LENGTH);
      if (next !== query) {
        query = next;
        state.queryChanged = true;
      }
    }

    // Results must reflect the query before a key that acts on them.
    function syncResults(state) {
      if (!state.queryChanged) return;
      updateResults();
      state.queryChanged = false;
      state.dirty = true;
    }

    function handleKey(str, key, pasted, state) {
      const name = key.name;

      if (key.ctrl && name === 'c') {
        finish(new Error('force closed'));
        return;
      }

      if (name === 'escape') {
        finish(null, null);
        return;
      }

      const isNavigation = NAVIGATION_KEYS.has(name);
      if (!isNavigation && (pasted || (typeof str === 'string' && Array.from(str).length > 1))) {
        // Text (a paste, type-ahead or an IME commit): edits apply in order,
        // but spaces and line breaks never toggle or open anything.
        if (name === 'backspace') backspace(state);
        else if (key.ctrl && name === 'u') clearQuery(state);
        else if (typeof str === 'string') typeText(str, state);
        return; // anything else: stray escape sequences
      }

      if (name === 'tab') {
        finish(null, Array.from(selectedIds));
        return;
      }

      syncResults(state);
      if (name === 'return' || name === 'enter') {
        const p = results[cursor];
        if (p) openDetail(p);
        return;
      }

      const count = results.length;
      const move = (next) => {
        if (count === 0) return;
        cursor = next;
        state.dirty = true;
      };
      const page = Math.max(1, pageSize);

      switch (name) {
        case 'up': return move((cursor - 1 + count) % count);
        case 'down': return move((cursor + 1) % count);
        case 'pageup': return move(Math.max(0, cursor - page));
        case 'pagedown': return move(Math.min(count - 1, cursor + page));
        case 'home': return move(0);
        case 'end': return move(count - 1);
        case 'space':
          if (toggle(results[cursor])) state.dirty = true;
          return;
        case 'backspace':
          backspace(state);
          return;
        default:
          break;
      }

      if (key.ctrl && name === 'u') {
        clearQuery(state);
        return;
      }

      if (key.ctrl || key.meta) return;
      if (typeof str === 'string') appendText(str, state);
    }

    function isPrintable(str) {
      return typeof str === 'string' && /[^\s\p{C}]/u.test(str);
    }

    function drain() {
      drainHandle = null;
      const batch = queue;
      queue = [];
      if (mode !== 'list') return;
      const pasted = batch.length > 1 && batch.some((e) => isPrintable(e.str));
      const state = { queryChanged: false, dirty: false };
      try {
        for (const { str, key } of batch) {
          if (mode !== 'list') return;
          handleKey(str, key, pasted, state);
        }
        if (mode !== 'list') return;
        syncResults(state);
        if (state.dirty) render();
      } catch (err) {
        finish(err);
      }
    }

    function onKeypress(str, key) {
      if (mode !== 'list') return;
      queue.push({ str, key: key || {} });
      if (!drainHandle) drainHandle = setImmediate(drain);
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
  footerLine,
  // re-exported text helpers
  stringWidth,
  truncate,
  wrapText,
  getVisualRowCount,
  sanitizeTerminalInput,
  sanitizeQueryInput
};
