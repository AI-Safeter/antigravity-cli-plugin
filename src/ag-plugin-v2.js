#!/usr/bin/env node

// ag-plugin entry point.
//   ag-plugin              -> interactive dashboard (needs a TTY)
//   ag-plugin <command>    -> scriptable commands, see src/cli/

const chalk = require('chalk');
const fs = require('fs-extra');
const path = require('path');
const {
  GLOBAL_PLUGIN_DIR,
  GLOBAL_SKILLS_DIR,
  LOCAL_PLUGIN_DIR,
  LOCAL_SKILLS_DIR,
  LEGACY_MIGRATION_FLAG,
  LEGACY_GLOBAL_SKILLS_DIR,
  NEW_SOURCE_ID_RE,
  SCOPES_COLLIDE
} = require('./core/paths');
// Registry entries, installed folder names, source names/URLs and error
// messages come from upstream repositories or user-editable files: every such
// string goes through these before it reaches a prompt, note or console line.
// safe(): one row (lists, messages); safeBlock(): multi-line (note bodies).
const { sanitizeLine: safe, sanitizeText: safeBlock } = require('./cli/sanitize');

// Interactive-only modules are required on first use so scripted commands
// (`ag-plugin list --json`, `--version`, ...) start fast and stay side-effect free.
function lazy(load) {
  let mod;
  return () => mod || (mod = load());
}
const clack = lazy(() => require('@clack/prompts'));
const inquirer = lazy(() => require('@inquirer/prompts'));
const installer = lazy(() => require('./utils/installer'));
const sourcesStore = lazy(() => require('./core/sources'));
const registryStore = lazy(() => require('./core/registry'));
const searchPrompt = lazy(() => require('./ui/search-prompt'));
const cliCommands = lazy(() => require('./cli/commands'));
const sourceUrl = lazy(() => require('./core/source-url'));

const V2_CYAN = chalk.hex('#22D3EE');
const V2_VIOLET = chalk.hex('#8B5CF6');

function showHeader() {
  console.clear();
  const title = ` ${V2_VIOLET.bold('ANTIGRAVITY-CLI')} ${V2_CYAN.bold('PLUGIN')} `;
  const line = V2_VIOLET('━'.repeat(title.length));
  console.log(`\n${line}\n${title}\n${line}\n`);
}

function pressEnter(message = 'Press Enter to return') {
  return inquirer().input({ message }).catch(() => {});
}

// Checkbox theme with an extra "esc go back" entry in the key help line.
function checkboxThemeWithEsc() {
  const { CLACK_THEME } = installer();
  return {
    ...CLACK_THEME,
    style: {
      ...CLACK_THEME.style,
      keysHelpTip: (keys) => {
        const allKeys = [...keys, ['esc', 'go back']];
        return chalk.dim(
          allKeys.map(([key, action]) => `${chalk.bold(key)} ${action}`).join(' • ')
        );
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests): they build every prompt choice and note
// body that contains upstream text, sanitized.

function truncateLine(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Installed state as the dashboard shows it. When project scope would be the
// user scope (home directory) everything counts as user scope.
function normalizeInstalledState(state, scopesCollide = SCOPES_COLLIDE) {
  return cliCommands().normalizeInstalled(state, scopesCollide);
}

const PROJECT_SCOPE_UNAVAILABLE =
  'Project scope is unavailable here: in your home directory it would be your user scope.';

// Scope picker choices. `Separator` is inquirer's (injected for tests).
function scopeChoices(scopesCollide, Separator) {
  const choices = [{ name: '👤 User Scope (Global - available across all projects)', value: 'user' }];
  if (scopesCollide) {
    choices.push(new Separator(chalk.dim(PROJECT_SCOPE_UNAVAILABLE)));
  } else {
    choices.push({ name: '📂 Project Scope (Local - available in current workspace only)', value: 'project' });
  }
  return choices;
}

const categoryOf = (plugin) => plugin.category || 'uncategorized';

// Browse menu: "All", then every category that has plugins, in categories.json
// order (e.g. "Custom Sources" for skills of user-added sources). A category
// the registry uses but categories.json does not describe is still listed,
// by its id and after the known ones, as `ag-plugin categories` does.
function categoryChoices(registry, categoriesMeta) {
  const counts = {};
  registry.forEach(p => {
    const c = categoryOf(p);
    counts[c] = (counts[c] || 0) + 1;
  });
  const known = categoriesMeta.filter(c => c && c.id);
  const knownIds = new Set(known.map(c => c.id));
  const unknown = Object.keys(counts).filter(id => !knownIds.has(id)).map(id => ({ id }));
  return [
    { name: `🌐 All Categories (${registry.length})`, value: '__all__' },
    ...known
      .filter(c => counts[c.id])
      .sort((a, b) => (a.order || 99) - (b.order || 99))
      .concat(unknown)
      .map(c => ({ name: `${safe(c.label || c.id)} (${counts[c.id]})`, value: c.id }))
  ];
}

// Plugins of one category choice ('__all__': every plugin).
function pluginsInCategory(registry, categoryId) {
  return categoryId === '__all__' ? registry : registry.filter(p => categoryOf(p) === categoryId);
}

function pluginChoice(p, installedSet) {
  return {
    name: `${installedSet.has(p.id) ? chalk.green('● ') : '  '}${safe(p.name || p.id)} (${safe(p.id)})`,
    value: p.id,
    description: truncateLine(safe(p.description || ''), 80)
  };
}

function displayNameOf(registry, id) {
  const p = registry.find(item => item.id === id);
  return safe(p ? (p.name || id) : id);
}

// One choice per installed (scope, plugin) pair; value is "<scope>:<id>".
function installedPluginChoices(registry, global, local) {
  const label = (id) => {
    const p = registry.find(item => item.id === id);
    return p ? `${safe(p.name || id)} (${safe(id)})` : safe(id);
  };
  return [
    ...global.map(id => ({ name: `👤 [Global] ${label(id)}`, value: `user:${id}` })),
    ...local.map(id => ({ name: `📂 [Local] ${label(id)}`, value: `project:${id}` }))
  ];
}

// [body, title] pairs for clack notes after an install.
function installNotes(results) {
  const notes = [];
  if (results.success.length > 0) notes.push([results.success.map(safe).join(', '), 'Installed']);
  if (results.fail.length > 0) notes.push([results.fail.map(safe).join('\n'), 'Errors']);
  return notes;
}

// [body, title] pairs for clack notes after "Update all installed plugins".
function updateNotes(res, registry) {
  const scopeTag = (scope) => (scope === 'user' ? 'Global' : 'Local');
  const notes = [];
  if (res.updated.length > 0) {
    notes.push([res.updated.map(u => `${displayNameOf(registry, u.id)} (${scopeTag(u.scope)})`).join(', '), 'Updated']);
  }
  if (res.skipped.length > 0) {
    notes.push([res.skipped.map(u => `${safe(u.id)} (${scopeTag(u.scope)})`).join('\n'), 'Skipped (not in registry)']);
  }
  if (res.failed.length > 0) {
    notes.push([res.failed.map(f => safe(f.error || `${f.id}: update failed`)).join('\n'), 'Errors']);
  }
  return notes;
}

function syncFailureNote(failed) {
  return failed.map(f => `${safe(f.name || f.id)}: ${safe(f.error)}`).join('\n');
}

// Lines of the "Active Sources" overview in Manage Skill Sources.
function sourceLines(sources) {
  return sources.map(src => {
    const status = src.enabled ? chalk.green('● Enabled') : chalk.gray('○ Disabled');
    const urlText = src.url === 'local' ? chalk.dim('(Local plugins/)') : chalk.dim(`(${safe(src.url)})`);
    return ` - ${chalk.cyan(safe(src.name || src.id))} [${safe(src.id)}] : ${status} ${urlText}`;
  });
}

function sourceChoiceName(src) {
  const name = safe(src.name || src.id);
  const id = safe(src.id);
  return name === id ? id : `${name} (${id})`;
}

// Validators of the "Add Custom Git Source" form: the same rules the core
// applies (NEW_SOURCE_ID_RE, validateSourceUrl), checked before saving.
function validateNewSourceId(value, sources) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id) return 'ID is required.';
  if (!NEW_SOURCE_ID_RE.test(id)) {
    return 'Use lowercase letters, digits and "-", starting with a letter or digit (e.g. my-skills).';
  }
  if (sources.some(s => s && s.id === id)) return 'Source ID already exists.';
  return true;
}

function validateNewSourceName(value) {
  return safe(value) ? true : 'Name is required.';
}

function validateNewSourceUrl(value) {
  const reason = sourceUrl().validateSourceUrl(typeof value === 'string' ? value.trim() : value);
  return reason === null ? true : reason;
}

// The source record saved for a completed "Add Custom Git Source" form.
function newSourceRecord({ id, name, url }) {
  return { id: id.trim(), name: safe(name), url: url.trim(), enabled: true };
}

// Note shown once a custom source is saved. generateRegistry indexes skills of
// non-builtin sources under the `custom` category ("Custom Sources").
function addedSourceNote(record) {
  return `Added source "${safe(record.name)}". Its skills appear under "Custom Sources" ` +
    `in Browse after "Sync & Rebuild Registry".`;
}

// ---------------------------------------------------------------------------
// Dashboard screens

async function handleInstall(selectedIds, registry) {
  if (selectedIds.length === 0) return;
  const { spinner, note, confirm, isCancel } = clack();
  const { runWithEscape, isInquirerCancel, installPluginsCore, CLACK_THEME } = installer();

  const confirmed = await confirm({
    message: `Install ${V2_CYAN(selectedIds.length)} plugins?`,
  });

  if (isCancel(confirmed) || !confirmed) return;

  let scope;
  try {
    scope = await runWithEscape(inquirer().select, {
      message: 'Select installation scope:',
      choices: scopeChoices(SCOPES_COLLIDE, inquirer().Separator),
      theme: CLACK_THEME
    });
  } catch (err) {
    if (isInquirerCancel(err)) return;
    throw err;
  }

  const s = spinner();
  s.start(`Installing ${selectedIds.length} plugins...`);

  const results = await installPluginsCore(selectedIds, registry, scope);

  s.stop(`Installed ${results.success.length} plugins, ${results.fail.length} failed.`);
  for (const [body, title] of installNotes(results)) note(body, title);

  await pressEnter();
}

async function browseAndInstall(registry) {
  const { getInstalledPlugins, runWithEscape, isInquirerCancel, CLACK_THEME } = installer();
  const { all: installed } = normalizeInstalledState(await getInstalledPlugins());
  const installedSet = new Set(installed);
  const categoriesMeta = registryStore().loadCategoriesMeta();

  // Step 1: ask which category to browse (or "All").
  let filteredRegistry = registry;
  if (categoriesMeta.length > 0) {
    let categoryChoice;
    try {
      categoryChoice = await runWithEscape(inquirer().select, {
        message: 'Browse by category:',
        choices: categoryChoices(registry, categoriesMeta),
        pageSize: 20,
        theme: CLACK_THEME
      });
    } catch (err) {
      if (isInquirerCancel(err)) return;
      throw err;
    }
    filteredRegistry = pluginsInCategory(registry, categoryChoice);
  }

  // Single checkbox: "Install all" sentinel sits at the top, individual
  // plugins below. Toggling the sentinel + Enter installs everything;
  // toggling specific items + Enter installs just those.
  const SELECT_ALL = '__select_all__';
  const scopeLabel = filteredRegistry === registry
    ? `all ${filteredRegistry.length} plugins`
    : `all ${filteredRegistry.length} in this category`;
  const notInstalledCount = filteredRegistry.filter(p => !installedSet.has(p.id)).length;

  let selectedIds;
  try {
    selectedIds = await runWithEscape(inquirer().checkbox, {
      message: `Select plugins (Space: toggle, Enter: install, Esc: back):`,
      choices: [
        {
          name: chalk.bold.hex('#22D3EE')(`✅ Install ${scopeLabel}`),
          value: SELECT_ALL,
          description: `${notInstalledCount} not yet installed`
        },
        ...filteredRegistry.map(p => pluginChoice(p, installedSet))
      ],
      pageSize: 15,
      theme: checkboxThemeWithEsc()
    });
  } catch (err) {
    if (isInquirerCancel(err)) return;
    throw err;
  }

  // If the sentinel was checked, expand to every plugin in the current scope.
  if (selectedIds && selectedIds.includes(SELECT_ALL)) {
    selectedIds = filteredRegistry.map(p => p.id);
  }

  if (selectedIds && selectedIds.length > 0) {
    await handleInstall(selectedIds, registry);
  }
}

async function searchAndInstall(registry) {
  const { getInstalledPlugins, isInquirerCancel } = installer();
  const { all: installed } = normalizeInstalledState(await getInstalledPlugins());

  let selectedIds;
  try {
    selectedIds = await searchPrompt().interactiveSearchCheckbox(registry, installed);
  } catch (err) {
    if (isInquirerCancel(err)) {
      return;
    }
    throw err;
  }

  if (selectedIds === null) {
    return; // Exit silently on Esc
  }

  if (selectedIds.length === 0) {
    clack().note('No plugins selected for installation.', 'Search');
    await pressEnter();
    return;
  }

  await handleInstall(selectedIds, registry);
}

function splitScopedValue(value) {
  const i = value.indexOf(':');
  return { scope: value.slice(0, i), id: value.slice(i + 1) };
}

async function uninstallSelected(registry, pluginChoices) {
  const { spinner, note, confirm, isCancel } = clack();
  const { runWithEscape, uninstallPlugin } = installer();

  let selectedToUninstall;
  try {
    selectedToUninstall = await runWithEscape(inquirer().checkbox, {
      message: 'Select plugins to uninstall (Space: toggle, Enter: uninstall, Esc: go back):',
      choices: pluginChoices,
      pageSize: 15,
      theme: checkboxThemeWithEsc()
    });
  } catch (err) {
    return;
  }

  if (!selectedToUninstall || selectedToUninstall.length === 0) return;

  const confirmed = await confirm({
    message: `Uninstall the ${chalk.red(selectedToUninstall.length)} selected plugins?`
  });
  if (!confirmed || isCancel(confirmed)) return;

  const s = spinner();
  s.start(`Uninstalling ${selectedToUninstall.length} plugins...`);
  const results = { success: [], fail: [] };
  for (const item of selectedToUninstall) {
    const { scope, id } = splitScopedValue(item);
    const displayName = displayNameOf(registry, id);
    try {
      await uninstallPlugin(id, scope);
      results.success.push(displayName);
    } catch (err) {
      results.fail.push(`${displayName}: ${safe(err.message)}`);
    }
  }
  if (results.fail.length === 0) {
    s.stop(`Uninstalled ${results.success.length} plugins.`);
    note(results.success.join(', '), 'Uninstalled');
  } else {
    s.stop(`Uninstalled ${results.success.length} plugins, ${results.fail.length} failed.`);
    if (results.success.length > 0) {
      note(results.success.join(', '), 'Uninstalled');
    }
    note(results.fail.join('\n'), 'Errors');
  }
  await pressEnter();
}

// Same logic as `ag-plugin update`: reinstall every installed plugin the
// registry knows, in each scope it is installed in.
async function updateAllInstalled(registry, installedState) {
  const { spinner, note, confirm, isCancel } = clack();
  const { updateInstalledPlugins, resolveDeps } = cliCommands();

  const total = installedState.global.length + installedState.local.length;
  const confirmed = await confirm({
    message: `Reinstall ${V2_CYAN(total)} installed plugins? (sources are fetched only when needed)`
  });
  if (!confirmed || isCancel(confirmed)) return;

  const s = spinner();
  s.start(`Updating ${total} plugins...`);
  let res;
  try {
    res = await updateInstalledPlugins(resolveDeps(), { registry, installed: installedState });
  } catch (err) {
    s.stop(`Update failed: ${safe(err.message)}`);
    await pressEnter();
    return;
  }
  s.stop(`Updated ${res.updated.length} plugins, ${res.failed.length} failed.`);
  for (const [body, title] of updateNotes(res, registry)) note(body, title);
  await pressEnter();
}

async function manageActivePlugins(registry) {
  const { spinner, note, confirm, isCancel } = clack();
  const { getInstalledPlugins, runWithEscape, uninstallPlugin, CLACK_THEME } = installer();

  while (true) {
    const installedState = normalizeInstalledState(await getInstalledPlugins());
    const { global, local } = installedState;

    if (global.length === 0 && local.length === 0) {
      note('No plugins currently installed.', 'Installed Plugins');
      await pressEnter();
      return;
    }

    const pluginChoices = installedPluginChoices(registry, global, local);
    const choices = [];

    // Only show uninstall option if there's more than one plugin installed in total
    if (pluginChoices.length > 1) {
      choices.push({ name: '🗑️ Uninstall Selected Plugins', value: 'selected_uninstall' });
    }
    choices.push({ name: '♻️ Update all installed plugins', value: 'update_all' });
    choices.push(...pluginChoices);
    choices.push({ name: '⬅️ Go back to main dashboard', value: 'back' });

    let selectedChoice;
    try {
      selectedChoice = await runWithEscape(inquirer().select, {
        message: 'Installed Plugins (Select a plugin to manage):',
        choices,
        theme: CLACK_THEME
      });
    } catch (err) {
      return; // Return silently on Escape/Ctrl+C
    }

    if (selectedChoice === 'back') {
      return;
    }

    if (selectedChoice === 'selected_uninstall') {
      await uninstallSelected(registry, pluginChoices);
      continue;
    }

    if (selectedChoice === 'update_all') {
      await updateAllInstalled(registry, installedState);
      continue;
    }

    const { scope, id } = splitScopedValue(selectedChoice);
    const displayName = displayNameOf(registry, id);
    const scopeLabel = scope === 'user' ? 'Global' : 'Local';

    let action;
    try {
      action = await runWithEscape(inquirer().select, {
        message: `${displayName} (${scopeLabel} Scope)`,
        choices: [
          { name: `🗑️ Uninstall this plugin`, value: 'uninstall' },
          { name: `⬅️ Go back`, value: 'back' }
        ],
        theme: CLACK_THEME
      });
    } catch (err) {
      continue;
    }

    if (action === 'uninstall') {
      const confirmed = await confirm({
        message: `Uninstall ${chalk.red(displayName)} (${scopeLabel})?`
      });

      if (confirmed && !isCancel(confirmed)) {
        const s = spinner();
        s.start(`Uninstalling ${displayName}...`);
        try {
          await uninstallPlugin(id, scope);
          s.stop(`Uninstalled ${displayName}.`);
        } catch (err) {
          s.stop(`Failed: ${safe(err.message)}`);
          await pressEnter();
        }
      }
    }
  }
}

async function syncAndRebuildRegistry(sources) {
  const { spinner, note } = clack();
  const { syncAndRebuild, syncProgressMessage, resolveDeps } = cliCommands();

  const s = spinner();
  s.start('Syncing skill sources and rebuilding registry...');
  try {
    const res = await syncAndRebuild(resolveDeps(), {
      sources,
      onProgress: (event) => s.message(syncProgressMessage(event))
    });
    s.stop(`Registry rebuilt successfully! Synced ${res.synced.length} repos, ${res.failed.length} failed.`);
    if (res.failed.length > 0) {
      note(syncFailureNote(res.failed), 'Sync Failures');
    } else {
      note('All sources synced successfully. The registry is fully updated!', 'Sync Success');
    }
  } catch (err) {
    s.stop(`Failed to rebuild registry: ${safe(err.message)}`);
  }

  await pressEnter('Press Enter to continue');
}

async function manageSources() {
  const { note, confirm, isCancel } = clack();
  const { runWithEscape, CLACK_THEME } = installer();
  const { loadSources, saveSources } = sourcesStore();
  const { input, select, checkbox } = inquirer();

  while (true) {
    const sources = await loadSources({ seed: true });

    showHeader();
    const titleLine = ` ${V2_CYAN.bold('⚙️  MANAGE SKILL SOURCES')} `;
    const decorationLine = V2_VIOLET('━'.repeat(titleLine.length));
    console.log(`\n${decorationLine}\n${titleLine}\n${decorationLine}\n`);

    console.log(chalk.bold('Active Sources:'));
    sourceLines(sources).forEach(line => console.log(line));
    console.log('\n');

    let action;
    try {
      action = await runWithEscape(select, {
        message: 'Manage Skill Sources Action:',
        choices: [
          { name: '🔄 Sync & Rebuild Registry', value: 'sync', description: 'Clone/pull enabled repositories and scan for skills' },
          { name: '✏️  Enable/Disable Sources', value: 'toggle', description: 'Choose which sources to index' },
          { name: '➕ Add Custom Git Source', value: 'add', description: 'Register a new external git repository' },
          { name: '🗑️  Remove Custom Git Source', value: 'remove', description: 'Delete a registered custom source' },
          { name: '⬅️  Go Back', value: 'back' }
        ],
        theme: CLACK_THEME
      });
    } catch (err) {
      return; // Return silently on Escape/Ctrl+C
    }

    if (action === 'back') {
      return;
    }

    if (action === 'sync') {
      await syncAndRebuildRegistry(sources);
    }

    if (action === 'toggle') {
      let selectedIds;
      try {
        selectedIds = await runWithEscape(checkbox, {
          message: 'Select sources to enable:',
          choices: sources.map(src => ({
            name: sourceChoiceName(src),
            value: src.id,
            checked: Boolean(src.enabled)
          })),
          theme: CLACK_THEME
        });
      } catch (err) {
        continue;
      }

      if (selectedIds) {
        sources.forEach(src => {
          src.enabled = selectedIds.includes(src.id);
        });
        await saveSources(sources);
        note('Source settings updated.', 'Sources');
        await pressEnter('Press Enter to continue');
      }
    }

    if (action === 'add') {
      let id, name, url;
      try {
        id = await runWithEscape(input, {
          message: 'Enter unique source ID (kebab-case):',
          validate: (val) => validateNewSourceId(val, sources)
        });

        name = await runWithEscape(input, {
          message: 'Enter human-readable source name:',
          validate: validateNewSourceName
        });

        url = await runWithEscape(input, {
          message: 'Enter Git repository URL:',
          validate: validateNewSourceUrl
        });
      } catch (err) {
        continue;
      }

      const record = newSourceRecord({ id, name, url });
      sources.push(record);
      await saveSources(sources);
      note(addedSourceNote(record), 'Sources');
      await pressEnter('Press Enter to continue');
    }

    if (action === 'remove') {
      const customSources = sources.filter(s => !s.builtin && s.id !== 'local');
      if (customSources.length === 0) {
        note('No custom sources available to remove.', 'Sources');
        await pressEnter('Press Enter to continue');
        continue;
      }

      let selectedId;
      try {
        selectedId = await runWithEscape(select, {
          message: 'Select custom source to remove:',
          choices: [
            ...customSources.map(s => ({ name: sourceChoiceName(s), value: s.id })),
            { name: '⬅️ Go back', value: 'back' }
          ],
          theme: CLACK_THEME
        });
      } catch (err) {
        continue;
      }

      if (selectedId && selectedId !== 'back') {
        const confirmed = await confirm({
          message: `Are you sure you want to remove the source "${safe(selectedId)}"? This will not delete its local cache.`
        });
        if (confirmed && !isCancel(confirmed)) {
          const updatedSources = sources.filter(s => s.id !== selectedId);
          await saveSources(updatedSources);
          note(`Removed source "${safe(selectedId)}".`, 'Sources');
          await pressEnter('Press Enter to continue');
        }
      }
    }
  }
}

// One-shot migration from the pre-v2 global skills path. Mirror to both
// GLOBAL_SKILLS_DIR (runtime path) and GLOBAL_PLUGIN_DIR (canonical
// "installed" marker - getInstalledPlugins reads this one) so migrated
// skills remain manageable from the UI.
async function migrateLegacySkills() {
  if (await fs.pathExists(LEGACY_MIGRATION_FLAG)) return;
  if (await fs.pathExists(LEGACY_GLOBAL_SKILLS_DIR)) {
    const skills = await fs.readdir(LEGACY_GLOBAL_SKILLS_DIR);
    for (const skill of skills) {
      const oldPath = path.join(LEGACY_GLOBAL_SKILLS_DIR, skill);
      for (const dest of [GLOBAL_SKILLS_DIR, GLOBAL_PLUGIN_DIR]) {
        const newPath = path.join(dest, skill);
        if (!(await fs.pathExists(newPath))) {
          await fs.copy(oldPath, newPath);
        }
      }
    }
  }
  await fs.ensureDir(path.dirname(LEGACY_MIGRATION_FLAG));
  await fs.writeFile(LEGACY_MIGRATION_FLAG, new Date().toISOString());
}

async function mainDashboard() {
  // Ensure target directories are ready
  try {
    await fs.ensureDir(GLOBAL_PLUGIN_DIR);
    await fs.ensureDir(GLOBAL_SKILLS_DIR);
    // In the home directory the project folders are the user scope's (or a
    // stray ~/.agents/skills): do not create them.
    if (!SCOPES_COLLIDE) {
      await fs.ensureDir(LOCAL_PLUGIN_DIR);
      await fs.ensureDir(LOCAL_SKILLS_DIR);
    }
    await migrateLegacySkills();
  } catch (err) {
    console.warn(chalk.yellow(`\nWarning: Cannot access target directories or migrate old skills.\nGlobal: ${GLOBAL_PLUGIN_DIR}\nLocal: ${LOCAL_PLUGIN_DIR}\nReason: ${safe(err.message)}\n`));
  }

  const { runWithEscape, isInquirerCancel, CLACK_THEME } = installer();

  while (true) {
    try {
      const registry = await registryStore().getRegistry();
      showHeader();

      const choice = await runWithEscape(inquirer().select, {
        message: 'antigravity-cli Ecosystem',
        choices: [
          { name: '📦 Browse & Install Selected', value: 'browse', description: `Explore all ${registry.length} plugins` },
          { name: '🔍 Search & Install Selected', value: 'search', description: 'Find plugins by keyword' },
          { name: '✅ Installed Plugins', value: 'status', description: 'Manage currently installed plugins' },
          { name: '⚙️  Manage Skill Sources', value: 'sources', description: 'Enable, disable, or add community skill repositories' },
          { name: '🚪 Exit', value: 'exit' }
        ],
        theme: CLACK_THEME
      });

      if (choice === 'exit') {
        process.exit(0);
      }

      if (choice === 'browse') await browseAndInstall(registry);
      if (choice === 'search') await searchAndInstall(registry);
      if (choice === 'status') await manageActivePlugins(registry);
      if (choice === 'sources') await manageSources();
    } catch (err) {
      if (isInquirerCancel(err)) {
        console.log(chalk.gray('\nExiting antigravity-cli Plugin Manager...'));
        process.exit(0);
      }
      console.error(chalk.red('\nError:'), safeBlock(err.message));
      await pressEnter();
    }
  }
}

// Graceful SIGINT handling (interactive dashboard only).
function installSigintHandler() {
  process.on('SIGINT', () => {
    process.stdout.write('\x1b[?25h'); // Restore cursor
    console.log(chalk.gray('\nExiting antigravity-cli Plugin Manager...'));
    process.exit(0);
  });
}

// Resolves to the process exit code. io overrides streams/env (tests).
async function main(argv = process.argv.slice(2), io = {}) {
  const {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env
  } = io;

  if (env.NO_COLOR) chalk.level = 0;

  if (argv.length === 0) {
    // Without a terminal the dashboard would hang waiting for keypresses.
    if (!stdin.isTTY || !stdout.isTTY) {
      const { formatGlobalHelp, readVersion } = require('./cli');
      stderr.write(`${formatGlobalHelp({ version: readVersion() })}\n\n` +
        `No command given and no interactive terminal detected. Run a command, e.g. 'ag-plugin list'.\n`);
      return 2;
    }
    installSigintHandler();
    await mainDashboard();
    return 0;
  }

  return require('./cli').run(argv, { stdout, stderr, env, deps: io.deps });
}

if (require.main === module) {
  // `ag-plugin list | head` closes the pipe early; that is not an error.
  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') process.exit(process.exitCode || 0);
    throw err;
  });
  main().then(
    (code) => { process.exitCode = code; },
    (err) => {
      console.error(chalk.red('\nFatal Error:'), safeBlock(err && err.message));
      process.exit(1);
    }
  );
}

module.exports = {
  main,
  // Dashboard screens and helpers, exported for tests.
  screens: { handleInstall, browseAndInstall, manageActivePlugins, manageSources },
  scopeChoices,
  categoryChoices,
  pluginChoice,
  installedPluginChoices,
  displayNameOf,
  installNotes,
  updateNotes,
  syncFailureNote,
  sourceLines,
  sourceChoiceName,
  validateNewSourceId,
  validateNewSourceName,
  validateNewSourceUrl,
  newSourceRecord,
  addedSourceNote,
  pluginsInCategory,
  normalizeInstalledState,
  PROJECT_SCOPE_UNAVAILABLE
};
