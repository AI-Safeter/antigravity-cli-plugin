// Scriptable commands (list, search, info, install, uninstall, update, sync,
// categories, sources).
//
// Every command is `async (options, { out, deps }) => ({ exitCode, data, render })`:
//   - data:   the JSON document printed with --json
//   - render: prints the human-readable form via `out`
// The runner (src/cli/index.js) chooses which one to emit. Commands never write
// to stdout themselves, so --json output stays a single document.
//
// Dependencies are injected (see resolveDeps) and the real modules are only
// required on first use, so tests can run every command against fakes.

const { CliError, UsageError, EXIT_OK, EXIT_FAILURE } = require('./errors');
const { closest, suggestPluginIds } = require('./suggest');
const { oneLine, sanitize, truncate, tildify } = require('./output');

const DEFAULT_LOADERS = {
  getRegistry: () => require('../core/registry').getRegistry,
  loadCategoriesMeta: () => require('../core/registry').loadCategoriesMeta,
  getInstalledPlugins: () => require('../utils/installer').getInstalledPlugins,
  installPluginsCore: () => require('../utils/installer').installPluginsCore,
  uninstallPlugin: () => require('../utils/installer').uninstallPlugin,
  loadSources: () => require('../core/sources').loadSources,
  syncSources: () => require('../core/sources').syncSources,
  generateRegistry: () => require('../../scripts/update-registry').generateRegistry,
  readSkillBody: () => require('../core/skill-content').readSkillBody,
  createSearcher: () => require('../core/search').createSearcher,
  userRegistryPath: () => require('../core/paths').USER_REGISTRY_PATH,
  // True when project scope would write into the user scope's folders (e.g.
  // running from the home directory). Everything is user scope then.
  scopesCollide: () => require('../core/paths').SCOPES_COLLIDE,
  pluginDirs: () => {
    const paths = require('../core/paths');
    return { user: paths.GLOBAL_PLUGIN_DIR, project: paths.LOCAL_PLUGIN_DIR };
  }
};

// Returns an object exposing every dependency; overrides win, the rest are
// required lazily on first access.
function resolveDeps(overrides = {}) {
  const deps = {};
  for (const [key, load] of Object.entries(DEFAULT_LOADERS)) {
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      deps[key] = overrides[key];
      continue;
    }
    let loaded = false;
    let value;
    Object.defineProperty(deps, key, {
      enumerable: true,
      get() {
        if (!loaded) {
          value = load();
          loaded = true;
        }
        return value;
      }
    });
  }
  return deps;
}

const SCOPES = ['user', 'project'];

// ---------------------------------------------------------------------------
// Shared helpers

// getInstalledPlugins() result with both lists present. When the scopes
// collide the project list is the user list read through another path, so it
// is dropped: everything installed there is user scope.
function normalizeInstalled(state, scopesCollide) {
  const s = state || {};
  const global = Array.isArray(s.global) ? s.global.slice() : [];
  const local = scopesCollide || !Array.isArray(s.local) ? [] : s.local.slice();
  return { all: [...new Set([...global, ...local])], global, local };
}

async function loadInstalled(deps) {
  return normalizeInstalled(await deps.getInstalledPlugins(), Boolean(deps.scopesCollide));
}

// Plugin ids name a single folder inside a scope's plugin directory. Anything
// that could address another folder is a usage error, never a path.
function isValidPluginId(id) {
  return typeof id === 'string' && id.trim() !== '' && id !== '.' && id !== '..' && !/[\\/]/.test(id);
}

function assertValidIds(ids, command) {
  const invalid = ids.filter(id => !isValidPluginId(id));
  if (invalid.length === 0) return;
  throw new UsageError(
    `Invalid plugin id${invalid.length > 1 ? 's' : ''}: ${invalid.map(id => `'${oneLine(id)}'`).join(', ')}.`,
    {
      command,
      details: { invalid },
      hint: "Plugin ids are single names without '/' or '\\' (see 'ag-plugin list --installed')."
    }
  );
}

function scopesCollideError(command) {
  const fix = command === 'install'
    ? 'Use -g to install into user scope'
    : 'Use -g (or no scope flag) to uninstall from user scope';
  return new UsageError(
    'You are in your home directory, so project scope would be your user scope.',
    {
      command,
      details: { reason: 'scopes-collide' },
      hint: `${fix}, or run 'ag-plugin ${command}' from a project directory.`
    }
  );
}

function scopeIndex(installed) {
  const map = new Map();
  const add = (id, scope) => {
    if (!map.has(id)) map.set(id, []);
    if (!map.get(id).includes(scope)) map.get(id).push(scope);
  };
  ((installed && installed.global) || []).forEach(id => add(id, 'user'));
  ((installed && installed.local) || []).forEach(id => add(id, 'project'));
  const scopesOf = id => (map.get(id) || []).slice();
  scopesOf.ids = () => [...map.keys()];
  return scopesOf;
}

function summarize(plugin, scopes) {
  return {
    id: plugin.id,
    name: plugin.name || plugin.id,
    description: plugin.description === undefined ? null : plugin.description,
    category: plugin.category || null,
    source: plugin.source || null,
    repository: plugin.repository || null,
    installed: scopes.length > 0,
    scopes
  };
}

async function loadRegistry(deps, out) {
  const registry = await deps.getRegistry({ log: out.json ? null : msg => out.warn(msg) });
  if (!Array.isArray(registry)) throw new CliError('Registry could not be loaded.');
  return registry;
}

// Per-id view of an installPluginsCore() result. Tolerates the pre-3.4
// installer shape ({ success, fail } without ids).
function normalizeInstallResult(ids, result) {
  const r = result || {};
  const messages = Array.isArray(r.fail) ? r.fail : [];
  const failedIds = Array.isArray(r.failedIds) ? r.failedIds : null;
  let installedIds;
  if (Array.isArray(r.installedIds)) installedIds = r.installedIds.slice();
  else if (failedIds) installedIds = ids.filter(id => !failedIds.includes(id));
  else installedIds = messages.length === 0 ? ids.slice() : [];

  let failed;
  if (failedIds) {
    failed = failedIds.map((id, i) => ({
      id,
      error: failedIds.length === messages.length
        ? messages[i]
        : (messages.find(m => String(m).includes(id)) || null)
    }));
  } else {
    failed = messages.map(error => ({ id: null, error }));
  }
  return { installedIds, failed };
}

function formatScopes(scopes) {
  return scopes.join(', ');
}

function didYouMean(suggestions) {
  if (!suggestions || suggestions.length === 0) return null;
  return `Did you mean ${suggestions.map(s => `'${s}'`).join(', ')}?`;
}

function renderPluginList(out, items) {
  const { c } = out;
  if (items.length === 0) return;
  const rows = items.map(p => ({ p, id: oneLine(p.id) }));
  const idWidth = Math.min(44, Math.max(...rows.map(r => r.id.length)));
  for (const { p, id } of rows) {
    const mark = p.installed ? c.green('●') : ' ';
    const scopes = p.installed ? ` [${formatScopes(p.scopes)}]` : '';
    const fixed = 2 + Math.max(idWidth, id.length) + 2 + scopes.length;
    const desc = truncate(oneLine(p.description || ''), out.columns ? out.columns - fixed : 0);
    out.print(`${mark} ${c.cyan(id.padEnd(idWidth))}  ${c.dim(desc)}${c.green(scopes)}`.trimEnd());
  }
}

// ---------------------------------------------------------------------------
// Logic shared with the interactive dashboard

function isSyncableSource(src) {
  return Boolean(src && src.enabled && src.id !== 'local' && src.url !== 'local');
}

// Clone/pull enabled remote sources, then rebuild the user registry from the
// cache. Never throws for a single failing source (reported in `failed`);
// throws only when the registry itself cannot be written.
async function syncAndRebuild(deps, { sources, concurrency, onProgress } = {}) {
  const allSources = sources || await deps.loadSources();
  const remote = allSources.filter(isSyncableSource);

  const syncOpts = { update: true, onProgress };
  if (concurrency) syncOpts.concurrency = concurrency;
  const result = (remote.length > 0 ? await deps.syncSources(remote, syncOpts) : null) || {};

  const registryPath = deps.userRegistryPath;
  const registry = await deps.generateRegistry({
    registryPath,
    sources: allSources,
    allowEmptyCache: true,
    log: null
  });

  return {
    synced: Array.isArray(result.synced) ? result.synced : [],
    failed: Array.isArray(result.failed) ? result.failed : [],
    registryPath,
    plugins: registry && Array.isArray(registry.plugins) ? registry.plugins : null
  };
}

// Reinstall every installed plugin that the registry knows about, into each
// scope it is installed in. Plugins missing from the registry are skipped.
async function updateInstalledPlugins(deps, { registry, installed } = {}) {
  const state = normalizeInstalled(installed || await deps.getInstalledPlugins(), Boolean(deps.scopesCollide));
  const known = new Set(registry.map(p => p.id));
  const updated = [];
  const failed = [];
  const skipped = [];

  const byScope = { user: state.global, project: state.local };
  for (const scope of SCOPES) {
    const ids = [];
    for (const id of byScope[scope]) {
      if (known.has(id)) ids.push(id);
      else skipped.push({ id, scope });
    }
    if (ids.length === 0) continue;
    let result;
    try {
      result = await deps.installPluginsCore(ids, registry, scope);
    } catch (err) {
      ids.forEach(id => failed.push({ id, scope, error: err.message }));
      continue;
    }
    const norm = normalizeInstallResult(ids, result);
    norm.installedIds.forEach(id => updated.push({ id, scope }));
    norm.failed.forEach(f => failed.push({ id: f.id, scope, error: f.error }));
  }
  return { updated, failed, skipped };
}

function syncProgressMessage(event) {
  const verb = event.status === 'start' ? 'Syncing' : event.status === 'fail' ? 'Failed' : 'Synced';
  return `[${event.completed}/${event.total}] ${verb} ${oneLine(event.name || event.id)}`;
}

// Same ranking as the dashboard's search screen (src/core/search.js), with
// the same category labels. A blank query matches nothing here.
function searchPlugins(deps, registry, query, limit) {
  if (String(query || '').trim() === '') return [];
  let categoryLabels;
  try {
    categoryLabels = new Map((deps.loadCategoriesMeta() || []).map(m => [m.id, m.label || m.id]));
  } catch (err) {
    categoryLabels = new Map();
  }
  const results = deps.createSearcher(registry.filter(p => p && p.id), { categoryLabels }).search(query);
  return limit ? results.slice(0, limit) : results;
}

// ---------------------------------------------------------------------------
// Commands

// Ids of configured sources (sources.json), or [] when they cannot be read.
async function configuredSourceIds(deps) {
  try {
    const list = await deps.loadSources();
    return Array.isArray(list) ? list.map(s => s && s.id).filter(id => typeof id === 'string') : [];
  } catch (err) {
    return [];
  }
}

async function list(opts, { out, deps }) {
  const registry = await loadRegistry(deps, out);
  const installed = await loadInstalled(deps);
  const scopesOf = scopeIndex(installed);

  let plugins = registry;
  if (opts.category) {
    const meta = deps.loadCategoriesMeta() || [];
    const known = new Set([...meta.map(m => m.id), ...registry.map(p => p.category || 'uncategorized')]);
    if (!known.has(opts.category)) {
      const suggestions = closest(opts.category, [...known]);
      throw new UsageError(`Unknown category '${opts.category}'.`, {
        command: 'list',
        details: { suggestions },
        hint: didYouMean(suggestions) || "Run 'ag-plugin categories' to see all categories."
      });
    }
    plugins = plugins.filter(p => (p.category || 'uncategorized') === opts.category);
  }
  if (opts.source) {
    // A configured source without registry entries (disabled, never synced,
    // empty) is valid and simply lists nothing.
    const known = new Set(registry.map(p => p.source || 'local'));
    if (!known.has(opts.source)) {
      (await configuredSourceIds(deps)).forEach(id => known.add(id));
    }
    if (!known.has(opts.source)) {
      const suggestions = closest(opts.source, [...known]);
      throw new UsageError(`Unknown source '${opts.source}': it is not configured and no plugins in the registry come from it.`, {
        command: 'list',
        details: { suggestions },
        hint: didYouMean(suggestions) || "Run 'ag-plugin sources' to see configured sources."
      });
    }
    plugins = plugins.filter(p => (p.source || 'local') === opts.source);
  }

  let items = plugins.map(p => summarize(p, scopesOf(p.id)));
  if (opts.installed) {
    items = items.filter(p => p.installed);
    // Installed plugins the registry no longer knows about (e.g. migrated
    // legacy skills) are still worth listing when no other filter applies.
    if (!opts.category && !opts.source) {
      const knownIds = new Set(registry.map(p => p.id));
      for (const id of scopesOf.ids()) {
        if (!knownIds.has(id)) items.push(summarize({ id }, scopesOf(id)));
      }
    }
  }

  return {
    exitCode: EXIT_OK,
    data: { count: items.length, plugins: items },
    render(o) {
      if (items.length === 0) {
        let message = 'No plugins match.';
        if (opts.installed) {
          message = scopesOf.ids().length > 0
            ? 'No installed plugins match these filters.'
            : 'No plugins installed.';
        }
        o.print(message);
        return;
      }
      renderPluginList(o, items);
      const installedCount = items.filter(p => p.installed).length;
      o.print();
      o.print(o.c.dim(`${items.length} plugin${items.length === 1 ? '' : 's'}` +
        (installedCount ? `, ${installedCount} installed (● = installed)` : '')));
    }
  };
}

async function search(opts, { out, deps }) {
  const registry = await loadRegistry(deps, out);
  const installed = await loadInstalled(deps);
  const scopesOf = scopeIndex(installed);

  const results = searchPlugins(deps, registry, opts.query, opts.limit)
    .map(p => summarize(p, scopesOf(p.id)));

  return {
    exitCode: EXIT_OK,
    data: { query: opts.query, count: results.length, results },
    render(o) {
      if (results.length === 0) {
        o.print(`No plugins match "${oneLine(opts.query)}".`);
        return;
      }
      renderPluginList(o, results);
      o.print();
      o.print(o.c.dim(`${results.length} result${results.length === 1 ? '' : 's'} for "${oneLine(opts.query)}"` +
        (results.length === opts.limit ? ` (limited to ${opts.limit}; use --limit to see more)` : '')));
    }
  };
}

function unknownIdError(ids, registry) {
  const unknown = ids.map(id => ({ id, suggestions: suggestPluginIds(id, registry) }));
  const lines = unknown.map(u => {
    const hint = didYouMean(u.suggestions);
    return `  ${oneLine(u.id)}${hint ? ` - ${hint}` : ''}`;
  });
  return new CliError(
    `Unknown plugin id${ids.length > 1 ? 's' : ''}: ${ids.map(oneLine).join(', ')}`,
    {
      exitCode: EXIT_FAILURE,
      details: { unknown },
      hint: `${lines.join('\n')}\nRun 'ag-plugin search <query>' to find plugin ids.`
    }
  );
}

async function info(opts, { out, deps }) {
  const registry = await loadRegistry(deps, out);
  const plugin = registry.find(p => p.id === opts.id);
  if (!plugin) throw unknownIdError([opts.id], registry);

  const installed = await loadInstalled(deps);
  const scopes = scopeIndex(installed)(plugin.id);
  let body = null;
  try {
    body = deps.readSkillBody(plugin) || null;
  } catch (err) {
    body = null;
  }

  let categoryLabel = null;
  try {
    const meta = (deps.loadCategoriesMeta() || []).find(m => m.id === plugin.category);
    categoryLabel = meta ? meta.label : null;
  } catch (err) {
    categoryLabel = null;
  }

  const data = { ...plugin, installed: scopes.length > 0, scopes, body };
  return {
    exitCode: EXIT_OK,
    data,
    render(o) {
      const { c } = o;
      const row = (label, value) => o.print(`${c.bold(label.padEnd(12))}${value}`);
      o.print(c.bold.cyan(oneLine(plugin.name || plugin.id)));
      o.print(oneLine(plugin.description || ''));
      o.print();
      row('id', oneLine(plugin.id));
      row('category', categoryLabel
        ? `${oneLine(categoryLabel)} (${oneLine(plugin.category)})`
        : oneLine(plugin.category || 'uncategorized'));
      row('source', oneLine(plugin.source || 'local'));
      if (plugin.repository) row('repository', oneLine(plugin.repository));
      row('installed', scopes.length ? c.green(formatScopes(scopes)) : c.dim('no'));
      o.print();
      if (body) {
        o.print(c.dim('─'.repeat(Math.min(o.columns || 60, 80))));
        o.print(sanitize(body));
      } else {
        o.print(c.dim(`SKILL.md is not available locally${plugin.source && plugin.source !== 'local' ? " (run 'ag-plugin sync' to fetch it)" : ''}.`));
      }
    }
  };
}

async function install(opts, { out, deps }) {
  assertValidIds(opts.ids, 'install');
  if (opts.scope === 'project' && deps.scopesCollide) throw scopesCollideError('install');
  const registry = await loadRegistry(deps, out);
  const known = new Set(registry.map(p => p.id));
  const unknown = opts.ids.filter(id => !known.has(id));
  if (unknown.length > 0) throw unknownIdError(unknown, registry);

  const directory = (deps.pluginDirs || {})[opts.scope] || null;
  const spin = out.spinner();
  spin.start(`Installing ${opts.ids.length} plugin${opts.ids.length === 1 ? '' : 's'} (${opts.scope} scope)...`);
  let result;
  try {
    result = await deps.installPluginsCore(opts.ids, registry, opts.scope);
  } finally {
    spin.stop();
  }
  const { installedIds, failed } = normalizeInstallResult(opts.ids, result);

  return {
    exitCode: failed.length > 0 ? EXIT_FAILURE : EXIT_OK,
    data: { scope: opts.scope, directory, installed: installedIds, failed },
    render(o) {
      const where = `${opts.scope} scope${directory ? ` (${tildify(directory)})` : ''}`;
      if (installedIds.length) {
        o.print(`${o.c.green('✔')} Installed ${installedIds.length} plugin${installedIds.length === 1 ? '' : 's'} into ${where}: ${installedIds.map(oneLine).join(', ')}`);
      }
      for (const f of failed) {
        o.print(`${o.c.red('✖')} ${oneLine(f.error || `${f.id}: install failed`)}`);
      }
    }
  };
}

async function uninstall(opts, { deps }) {
  assertValidIds(opts.ids, 'uninstall');
  if (opts.scopes && opts.scopes.includes('project') && deps.scopesCollide) {
    throw scopesCollideError('uninstall');
  }
  const installed = await loadInstalled(deps);
  const scopesOf = scopeIndex(installed);
  const removed = [];
  const failed = [];
  const notInstalled = [];

  for (const id of opts.ids) {
    // Only scopes where ag-plugin lists the id as installed: a folder of the
    // same name that ag-plugin did not install is never touched.
    const current = scopesOf(id);
    const targets = opts.scopes ? opts.scopes.filter(scope => current.includes(scope)) : current;
    let removedHere = false;
    let failedHere = false;
    for (const scope of targets) {
      try {
        const res = await deps.uninstallPlugin(id, scope);
        if (res !== false) {
          removed.push({ id, scope });
          removedHere = true;
        }
      } catch (err) {
        failed.push({ id, scope, error: err.message });
        failedHere = true;
      }
    }
    if (!removedHere && !failedHere) notInstalled.push(id);
  }

  const installedIds = scopesOf.ids();
  return {
    exitCode: failed.length > 0 ? EXIT_FAILURE : EXIT_OK,
    data: { removed, notInstalled, failed },
    render(o) {
      const byId = new Map();
      removed.forEach(r => byId.set(r.id, [...(byId.get(r.id) || []), r.scope]));
      for (const [id, scopes] of byId) {
        o.print(`${o.c.green('✔')} Removed ${oneLine(id)} (${formatScopes(scopes)})`);
      }
      for (const id of notInstalled) {
        const elsewhere = scopesOf(id);
        let msg = opts.scopes
          ? `${oneLine(id)} is not installed in ${opts.scopes[0]} scope`
          : `${oneLine(id)} is not installed`;
        if (elsewhere.length) msg += ` (installed in: ${formatScopes(elsewhere)})`;
        else {
          const hint = didYouMean(closest(id, installedIds).map(oneLine));
          if (hint) msg += `. ${hint}`;
        }
        o.warn(`! ${msg}`);
      }
      for (const f of failed) {
        o.print(`${o.c.red('✖')} ${oneLine(f.id)} (${f.scope}): ${oneLine(f.error)}`);
      }
    }
  };
}

function syncData(res) {
  return {
    synced: res.synced,
    failed: res.failed,
    registry: { path: res.registryPath, count: res.plugins ? res.plugins.length : null }
  };
}

function renderSync(o, res) {
  for (const id of res.synced) o.print(`${o.c.green('✔')} ${oneLine(id)}`);
  for (const f of res.failed) o.print(`${o.c.red('✖')} ${oneLine(f.name || f.id)}: ${oneLine(f.error)}`);
  const count = res.plugins ? `${res.plugins.length} plugins` : 'registry';
  o.print(`Rebuilt ${count} in ${tildify(res.registryPath)} (${res.synced.length} synced, ${res.failed.length} failed).`);
}

async function runSync(out, deps, { concurrency } = {}) {
  const spin = out.spinner();
  spin.start('Syncing sources...');
  try {
    return await syncAndRebuild(deps, {
      concurrency,
      onProgress: event => spin.message(syncProgressMessage(event))
    });
  } catch (err) {
    throw new CliError(`Failed to rebuild registry: ${err.message}`);
  } finally {
    spin.stop();
  }
}

async function sync(opts, { out, deps }) {
  const res = await runSync(out, deps, { concurrency: opts.concurrency });
  return {
    exitCode: res.failed.length > 0 ? EXIT_FAILURE : EXIT_OK,
    data: syncData(res),
    render(o) { renderSync(o, res); }
  };
}

async function update(opts, { out, deps }) {
  let syncRes = null;
  let registry = null;
  if (opts.sync) {
    syncRes = await runSync(out, deps);
    registry = syncRes.plugins;
  }
  if (!registry) registry = await loadRegistry(deps, out);

  const spin = out.spinner();
  spin.start('Updating installed plugins...');
  let res;
  try {
    res = await updateInstalledPlugins(deps, { registry });
  } finally {
    spin.stop();
  }

  const failedAny = res.failed.length > 0 || (syncRes && syncRes.failed.length > 0);
  const data = { updated: res.updated, failed: res.failed, skipped: res.skipped };
  if (syncRes) data.sync = syncData(syncRes);

  return {
    exitCode: failedAny ? EXIT_FAILURE : EXIT_OK,
    data,
    render(o) {
      if (syncRes) {
        renderSync(o, syncRes);
        o.print();
      }
      if (res.updated.length + res.failed.length + res.skipped.length === 0) {
        o.print('No plugins installed; nothing to update.');
        return;
      }
      for (const scope of SCOPES) {
        const ids = res.updated.filter(u => u.scope === scope).map(u => oneLine(u.id));
        if (ids.length) o.print(`${o.c.green('✔')} Updated ${ids.length} in ${scope} scope: ${ids.join(', ')}`);
      }
      for (const f of res.failed) {
        o.print(`${o.c.red('✖')} ${oneLine(f.id || '?')} (${f.scope}): ${oneLine(f.error || 'update failed')}`);
      }
      if (res.skipped.length) {
        o.warn(`! Skipped (not in registry): ${res.skipped.map(s => `${oneLine(s.id)} (${s.scope})`).join(', ')}`);
      }
    }
  };
}

async function categories(opts, { out, deps }) {
  const registry = await loadRegistry(deps, out);
  const meta = (deps.loadCategoriesMeta() || []).slice()
    .sort((a, b) => (a.order || 99) - (b.order || 99));
  const counts = {};
  registry.forEach(p => {
    const cat = p.category || 'uncategorized';
    counts[cat] = (counts[cat] || 0) + 1;
  });
  const items = meta.map(m => ({ id: m.id, label: m.label || m.id, count: counts[m.id] || 0 }));
  for (const id of Object.keys(counts)) {
    if (!items.some(i => i.id === id)) items.push({ id, label: id, count: counts[id] });
  }

  return {
    exitCode: EXIT_OK,
    data: { categories: items },
    render(o) {
      const rows = items.map(i => ({ id: oneLine(i.id), label: oneLine(i.label), count: String(i.count) }));
      const idWidth = Math.max(...rows.map(r => r.id.length), 2);
      const countWidth = Math.max(...rows.map(r => r.count.length), 1);
      for (const r of rows) {
        o.print(`${o.c.cyan(r.id.padEnd(idWidth))}  ${r.count.padStart(countWidth)}  ${o.c.dim(r.label)}`);
      }
    }
  };
}

async function sources(opts, { deps }) {
  const list = (await deps.loadSources()) || [];
  const items = list.map(s => ({
    id: s.id,
    name: s.name || s.id,
    url: s.url || null,
    enabled: Boolean(s.enabled),
    builtin: Boolean(s.builtin)
  }));

  return {
    exitCode: EXIT_OK,
    data: { sources: items },
    render(o) {
      const rows = items.map(s => ({ ...s, id: oneLine(s.id) }));
      const idWidth = Math.max(...rows.map(r => r.id.length), 2);
      for (const s of rows) {
        const mark = s.enabled ? o.c.green('●') : o.c.gray('○');
        const url = s.url === 'local' ? '(bundled plugins/)' : oneLine(s.url || '');
        o.print(`${mark} ${o.c.cyan(s.id.padEnd(idWidth))}  ${oneLine(s.name)} ${o.c.dim(url)}${s.builtin ? '' : o.c.yellow(' [custom]')}`);
      }
      const enabled = items.filter(s => s.enabled).length;
      o.print();
      o.print(o.c.dim(`${enabled}/${items.length} enabled`));
    }
  };
}

const COMMAND_HANDLERS = { list, search, info, install, uninstall, update, sync, categories, sources };

// Bind all command handlers to a set of (possibly fake) dependencies.
function createCommands(overrides = {}) {
  const deps = resolveDeps(overrides);
  const bound = {};
  for (const [name, fn] of Object.entries(COMMAND_HANDLERS)) {
    bound[name] = (opts, { out }) => fn(opts, { out, deps });
  }
  return bound;
}

module.exports = {
  createCommands,
  resolveDeps,
  normalizeInstalled,
  normalizeInstallResult,
  isValidPluginId,
  searchPlugins,
  syncAndRebuild,
  syncProgressMessage,
  updateInstalledPlugins,
  isSyncableSource
};
