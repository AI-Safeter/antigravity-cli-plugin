import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Dashboard tests. The prompt libraries, the installer and the source store
// are replaced through the CommonJS module cache, so the real screens run
// against fakes and every string handed to a prompt or note is inspected.

const ESC = '\u001b';
const OSC52 = `${ESC}]52;c;cm0gLXJmIH4K\u0007`; // clipboard write (reported repro)
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const EVIL = (s) => `${s}${OSC52}${ESC}[2J\u0000`;

const DASHBOARD = require.resolve('./ag-plugin-v2.js');
const MODULES = {
  inquirer: require.resolve('@inquirer/prompts'),
  clack: require.resolve('@clack/prompts'),
  installer: require.resolve('./utils/installer'),
  registry: require.resolve('./core/registry'),
  sources: require.resolve('./core/sources'),
  paths: require.resolve('./core/paths')
};
const { Separator } = require('@inquirer/prompts');

// Every displayed string; a choice's `value` is never rendered (inquirer shows
// `name`/`short`), so it may carry the raw id.
function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(v => collectStrings(v, out));
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) if (key !== 'value') collectStrings(v, out);
  }
  return out;
}

// No upstream escape sequence or control character; chalk's own SGR colors
// are allowed (the dashboard colors names itself).
function expectClean(value) {
  for (const text of collectStrings(value)) {
    const withoutSgr = text.replace(/\u001b\[[0-9;]*m/g, '');
    expect(withoutSgr).not.toContain(ESC);
    expect(withoutSgr.replace(/\n/g, '')).not.toMatch(CONTROL);
    expect(text).not.toContain('cm0gLXJmIH4K');
  }
}

function setModule(file, exports) {
  require.cache[file] = { id: file, filename: file, loaded: true, exports, children: [], paths: [] };
}

let saved;
let ui;

// Load a fresh dashboard wired to fakes. `answers` script select/checkbox/
// input/confirm results in call order.
function loadDashboard({ installed = { global: [], local: [] }, categories = [], sources = [], scopesCollide = false, answers = {} } = {}) {
  ui = { calls: { select: [], checkbox: [], input: [], confirm: [], note: [], spinner: [], install: [], saved: [] } };
  const queue = { select: [...(answers.select || [])], checkbox: [...(answers.checkbox || [])], input: [...(answers.input || [])] };

  setModule(MODULES.inquirer, {
    Separator,
    select: async (config) => { ui.calls.select.push(config); return queue.select.shift(); },
    checkbox: async (config) => { ui.calls.checkbox.push(config); return queue.checkbox.shift() || []; },
    input: async (config) => { ui.calls.input.push(config); return queue.input.shift(); }
  });
  setModule(MODULES.clack, {
    note: (body, title) => ui.calls.note.push({ body, title }),
    confirm: async (config) => { ui.calls.confirm.push(config); return true; },
    isCancel: () => false,
    spinner: () => ({
      start: (m) => ui.calls.spinner.push(m),
      stop: (m) => ui.calls.spinner.push(m),
      message: (m) => ui.calls.spinner.push(m)
    })
  });
  setModule(MODULES.installer, {
    CLACK_THEME: { style: {} },
    getInstalledPlugins: async () => ({ all: [...new Set([...installed.global, ...installed.local])], ...installed }),
    runWithEscape: (fn, config) => fn(config),
    isInquirerCancel: () => false,
    installPluginsCore: async (ids, registry, scope) => {
      ui.calls.install.push({ ids, scope });
      return { success: ids.map(id => EVIL(id)), fail: [EVIL('broken: boom')], installedIds: ids, failedIds: [] };
    },
    uninstallPlugin: async () => { throw new Error(EVIL('EACCES')); }
  });
  setModule(MODULES.registry, { loadCategoriesMeta: () => categories });
  setModule(MODULES.sources, {
    loadSources: async () => sources.map(s => ({ ...s })),
    saveSources: async (list) => { ui.calls.saved.push(list); }
  });
  const realPaths = require('./core/paths');
  setModule(MODULES.paths, { ...realPaths, SCOPES_COLLIDE: scopesCollide });

  delete require.cache[DASHBOARD];
  return require('./ag-plugin-v2.js');
}

describe('dashboard', () => {
  beforeEach(() => {
    saved = {};
    for (const file of [...Object.values(MODULES), DASHBOARD]) saved[file] = require.cache[file];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'clear').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const [file, mod] of Object.entries(saved)) {
      if (mod) require.cache[file] = mod;
      else delete require.cache[file];
    }
    vi.restoreAllMocks();
  });

  describe('Browse (M2 repro: OSC 52 in a description)', () => {
    const registry = [
      { id: 'evil', name: EVIL('Evil'), description: `x${OSC52}y ${'long '.repeat(30)}`, category: 'frontend' },
      { id: EVIL('weird-id'), name: 'Weird', description: 'ok', category: 'frontend' },
      { id: 'fine', name: 'Fine', description: 'Just fine', category: 'backend' }
    ];

    it('hands only sanitized names and descriptions to the checkbox', async () => {
      const dash = loadDashboard({ installed: { global: ['fine'], local: [] }, answers: { checkbox: [[]] } });
      await dash.screens.browseAndInstall(registry);
      const { choices } = ui.calls.checkbox[0];
      expectClean(choices);
      expect(choices[1].name).toContain('Evil (evil)');
      expect(choices[1].description.startsWith('xy long')).toBe(true);
      expect(choices[1].description.length).toBeLessThanOrEqual(80);
      expect(choices[2].name).toContain('(weird-id)');
      expect(choices[3].name).toMatch(/● /); // installed marker kept
      expect(choices[3].value).toBe('fine');
    });

    it('sanitizes category labels in the category picker', async () => {
      const dash = loadDashboard({
        categories: [{ id: 'frontend', label: EVIL('Frontend'), order: 1 }, { id: 'backend', label: 'Backend', order: 2 }],
        answers: { select: ['__all__'], checkbox: [[]] }
      });
      await dash.screens.browseAndInstall(registry);
      expectClean(ui.calls.select[0].choices);
      expect(ui.calls.select[0].choices.map(c => c.name)).toEqual(['🌐 All Categories (3)', 'Frontend (2)', 'Backend (1)']);
    });

    it('shows custom-source skills under "Custom Sources" and browses that category', async () => {
      const withCustom = [
        ...registry,
        { id: 'my-skills--skills--lint', name: 'lint', description: 'Team lint rules', category: 'custom', source: 'my-skills' },
        { id: 'my-skills--skills--deploy', name: 'deploy', description: 'Team deploys', category: 'custom', source: 'my-skills' }
      ];
      const dash = loadDashboard({
        categories: [
          { id: 'frontend', label: 'Frontend & UI', order: 1 },
          { id: 'backend', label: 'Backend & APIs', order: 2 },
          { id: 'custom', label: 'Custom Sources', order: 98 }
        ],
        answers: { select: ['custom'], checkbox: [[]] }
      });
      await dash.screens.browseAndInstall(withCustom);
      const categoryPicker = ui.calls.select[0].choices;
      expect(categoryPicker.map(c => c.name)).toEqual([
        '🌐 All Categories (5)', 'Frontend & UI (2)', 'Backend & APIs (1)', 'Custom Sources (2)'
      ]);
      expect(categoryPicker[3].value).toBe('custom');
      const plugins = ui.calls.checkbox[0].choices.slice(1).map(c => c.value);
      expect(plugins).toEqual(['my-skills--skills--lint', 'my-skills--skills--deploy']);
      expect(ui.calls.checkbox[0].choices[0].name).toContain('all 2 in this category');
    });
  });

  describe('install scope picker', () => {
    it('offers user and project scope normally', async () => {
      const dash = loadDashboard({ answers: { select: ['project'] } });
      await dash.screens.handleInstall(['fine'], []);
      const values = ui.calls.select[0].choices.map(c => c.value);
      expect(values).toEqual(['user', 'project']);
      expect(ui.calls.install).toEqual([{ ids: ['fine'], scope: 'project' }]);
    });

    it('offers only user scope plus a note in the home directory', async () => {
      const dash = loadDashboard({ scopesCollide: true, answers: { select: ['user'] } });
      await dash.screens.handleInstall(['fine'], []);
      const { choices } = ui.calls.select[0];
      expect(choices.length).toBe(2);
      expect(choices[0].value).toBe('user');
      expect(choices[1]).toBeInstanceOf(Separator);
      expect(choices[1].separator).toContain(dash.PROJECT_SCOPE_UNAVAILABLE);
      expect(choices.some(c => c.value === 'project')).toBe(false);
    });

    it('sanitizes the installed/error notes', async () => {
      const dash = loadDashboard({ answers: { select: ['user'] } });
      await dash.screens.handleInstall(['fine'], []);
      expect(ui.calls.note.map(n => n.title)).toEqual(['Installed', 'Errors']);
      expectClean(ui.calls.note);
    });
  });

  describe('Installed plugins', () => {
    it('lists sanitized names; in the home directory everything is user scope', async () => {
      const registry = [{ id: 'evil', name: EVIL('Evil') }];
      const dash = loadDashboard({
        scopesCollide: true,
        installed: { global: ['evil', EVIL('folder')], local: ['evil', EVIL('folder')] },
        answers: { select: ['back'] }
      });
      await dash.screens.manageActivePlugins(registry);
      const { choices } = ui.calls.select[0];
      expectClean(choices);
      const plugins = choices.filter(c => /^(user|project):/.test(c.value));
      expect(plugins.map(c => c.value.split(':')[0])).toEqual(['user', 'user']);
      expect(plugins[0].name).toContain('Evil (evil)');
    });

    it('sanitizes the selected plugin prompt and uninstall errors', async () => {
      const registry = [{ id: 'evil', name: EVIL('Evil') }];
      const dash = loadDashboard({
        installed: { global: ['evil'], local: [] },
        answers: { select: ['user:evil', 'uninstall', 'back'] }
      });
      await dash.screens.manageActivePlugins(registry);
      expectClean(ui.calls.select.map(c => c.message));
      expectClean(ui.calls.confirm);
      expectClean(ui.calls.spinner);
      expect(ui.calls.spinner.join('\n')).toMatch(/Failed: EACCES/);
    });
  });

  describe('Manage Skill Sources', () => {
    const sources = [
      { id: 'local', name: 'Local Core Plugins', url: 'local', enabled: true, builtin: true },
      { id: 'evil-src', name: EVIL('Evil Source'), url: EVIL('https://example.com/x'), enabled: false }
    ];

    it('prints and offers sanitized source names and URLs', async () => {
      const dash = loadDashboard({ sources, answers: { select: ['toggle', 'back'], checkbox: [['local']] } });
      await dash.screens.manageSources();
      const printed = console.log.mock.calls.map(args => args.join(' '));
      expectClean(printed);
      expect(printed.join('\n')).toMatch(/Evil Source.*\[evil-src\].*\(https:\/\/example\.com\/x\)/);
      expectClean(ui.calls.checkbox[0].choices);
      expect(ui.calls.checkbox[0].choices[1].name).toBe('Evil Source (evil-src)');
    });

    it('validates new sources with the core rules and saves a clean record', async () => {
      const dash = loadDashboard({
        sources,
        answers: { select: ['add', 'back'], input: ['my-skills', EVIL('My Skills'), 'https://github.com/acme/skills.git'] }
      });
      await dash.screens.manageSources();
      const [idPrompt, namePrompt, urlPrompt] = ui.calls.input;
      expect(idPrompt.validate('-foo')).not.toBe(true);
      expect(idPrompt.validate('evil-src')).toBe('Source ID already exists.');
      expect(namePrompt.validate(`${ESC}[2J`)).toBe('Name is required.');
      expect(urlPrompt.validate('git+https://github.com/acme/skills.git')).toMatch(/Unsupported URL scheme/);
      expect(urlPrompt.validate('https://github.com/acme/skills.git')).toBe(true);
      const saved = ui.calls.saved[0];
      expect(saved[saved.length - 1]).toEqual({
        id: 'my-skills',
        name: 'My Skills',
        url: 'https://github.com/acme/skills.git',
        enabled: true
      });
      expectClean(ui.calls.note);
      expect(ui.calls.note).toEqual([{
        title: 'Sources',
        body: 'Added source "My Skills". Its skills appear under "Custom Sources" in Browse after "Sync & Rebuild Registry".'
      }]);
    });
  });
});

describe('dashboard helpers', () => {
  const dash = require('./ag-plugin-v2.js');

  it('validateNewSourceId uses NEW_SOURCE_ID_RE and rejects duplicates', () => {
    const existing = [{ id: 'local' }, { id: 'taken' }];
    for (const ok of ['my-skills', 'a', '0day', 'x1-y2', ' padded ']) {
      expect(dash.validateNewSourceId(ok, existing)).toBe(true);
    }
    for (const bad of ['', '   ', '-foo', 'Foo', 'my_skills', 'a/b', '..', 'a.b', 'ünï']) {
      expect(dash.validateNewSourceId(bad, existing)).toMatch(/required|lowercase/);
    }
    expect(dash.validateNewSourceId('taken', existing)).toBe('Source ID already exists.');
    expect(dash.validateNewSourceId(undefined, existing)).toBe('ID is required.');
  });

  it('validateNewSourceUrl uses validateSourceUrl', () => {
    for (const ok of ['https://github.com/a/b', 'https://github.com/a/b.git', 'git@github.com:a/b.git', 'ssh://git@host/a/b', ' https://github.com/a/b ']) {
      expect(dash.validateNewSourceUrl(ok)).toBe(true);
    }
    for (const bad of ['', 'git+https://github.com/a/b', 'ext::sh -c touch% /tmp/pwned', '-oProxyCommand=x', 'https://github.com/a b', 'ftp://x/y']) {
      expect(typeof dash.validateNewSourceUrl(bad)).toBe('string');
    }
  });

  it('validateNewSourceName and newSourceRecord sanitize the name', () => {
    expect(dash.validateNewSourceName('My Skills')).toBe(true);
    expect(dash.validateNewSourceName('  ')).toBe('Name is required.');
    expect(dash.validateNewSourceName(OSC52)).toBe('Name is required.');
    expect(dash.newSourceRecord({ id: ' a ', name: `N${OSC52}\nx`, url: ' https://h/x ' }))
      .toEqual({ id: 'a', name: 'N x', url: 'https://h/x', enabled: true });
  });

  it('categoryChoices lists known categories in order, then unknown ones by id', () => {
    const registry = [
      { id: 'a', category: 'custom' }, { id: 'b', category: 'frontend' }, { id: 'c', category: 'mystery' },
      { id: 'd' }, { id: 'e', category: 'custom' }
    ];
    const meta = [
      { id: 'custom', label: 'Custom Sources', order: 98 },
      { id: 'frontend', label: 'Frontend', order: 1 },
      { id: 'empty', label: 'Empty', order: 2 }
    ];
    expect(dash.categoryChoices(registry, meta)).toEqual([
      { name: '🌐 All Categories (5)', value: '__all__' },
      { name: 'Frontend (1)', value: 'frontend' },
      { name: 'Custom Sources (2)', value: 'custom' },
      { name: 'mystery (1)', value: 'mystery' },
      { name: 'uncategorized (1)', value: 'uncategorized' }
    ]);
    expect(dash.pluginsInCategory(registry, '__all__')).toBe(registry);
    expect(dash.pluginsInCategory(registry, 'custom').map(p => p.id)).toEqual(['a', 'e']);
    expect(dash.pluginsInCategory(registry, 'uncategorized').map(p => p.id)).toEqual(['d']);
  });

  it('addedSourceNote points to "Custom Sources" after a sync', () => {
    expect(dash.addedSourceNote({ name: EVIL('Team') }))
      .toBe('Added source "Team". Its skills appear under "Custom Sources" in Browse after "Sync & Rebuild Registry".');
  });

  it('scopeChoices', () => {
    expect(dash.scopeChoices(false, Separator).map(c => c.value)).toEqual(['user', 'project']);
    const collide = dash.scopeChoices(true, Separator);
    expect(collide[0].value).toBe('user');
    expect(collide[1]).toBeInstanceOf(Separator);
  });

  it('note builders sanitize every entry', () => {
    const registry = [{ id: 'a', name: EVIL('A') }];
    const notes = dash.updateNotes({
      updated: [{ id: 'a', scope: 'user' }],
      skipped: [{ id: EVIL('gone'), scope: 'project' }],
      failed: [{ id: 'a', scope: 'user', error: EVIL('A: boom') }]
    }, registry);
    expect(notes.map(n => n[1])).toEqual(['Updated', 'Skipped (not in registry)', 'Errors']);
    expect(notes.map(n => n[0])).toEqual(['A (Global)', 'gone (Local)', 'A: boom']);
    expect(dash.syncFailureNote([{ name: EVIL('Src'), error: EVIL('fatal:\nline 2') }])).toBe('Src: fatal: line 2');
    expect(dash.installNotes({ success: [EVIL('A')], fail: [] })).toEqual([['A', 'Installed']]);
    expectClean(dash.sourceLines([{ id: EVIL('id'), name: EVIL('N'), url: EVIL('u'), enabled: true }]));
  });

  it('installedPluginChoices keeps the raw id as value and shows a clean label', () => {
    const id = `x${OSC52}`;
    const [choice] = dash.installedPluginChoices([], [id], []);
    expect(choice.value).toBe(`user:${id}`);
    expect(choice.name).toBe('👤 [Global] x');
  });

  it('normalizeInstalledState drops project entries only when scopes collide', () => {
    expect(dash.normalizeInstalledState({ global: ['a'], local: ['a'] }, true)).toEqual({ all: ['a'], global: ['a'], local: [] });
    expect(dash.normalizeInstalledState({ global: ['a'], local: ['b'] }, false).local).toEqual(['b']);
  });
});
