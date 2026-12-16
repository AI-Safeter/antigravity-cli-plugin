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
  LEGACY_GLOBAL_SKILLS_DIR
} = require('./core/paths');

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
      choices: [
        { name: '👤 User Scope (Global - available across all projects)', value: 'user' },
        { name: '📂 Project Scope (Local - available in current workspace only)', value: 'project' }
      ],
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

  if (results.success.length > 0) {
    note(results.success.join(', '), 'Installed');
  }
  if (results.fail.length > 0) {
    note(results.fail.join('\n'), 'Errors');
  }

  await pressEnter();
}

async function browseAndInstall(registry) {
  const { getInstalledPlugins, runWithEscape, isInquirerCancel, CLACK_THEME } = installer();
  const { all: installed } = await getInstalledPlugins();
  const installedSet = new Set(installed);
  const categoriesMeta = registryStore().loadCategoriesMeta();

  // Step 1: ask which category to browse (or "All").
  let filteredRegistry = registry;
  if (categoriesMeta.length > 0) {
    // Count plugins per category so we can show "(N)" hints.
    const counts = {};
    registry.forEach(p => {
      const c = p.category || 'uncategorized';
      counts[c] = (counts[c] || 0) + 1;
    });
    const categoryChoices = [
      { name: `🌐 All Categories (${registry.length})`, value: '__all__' },
      ...categoriesMeta
        .filter(c => counts[c.id])
        .sort((a, b) => (a.order || 99) - (b.order || 99))
        .map(c => ({ name: `${c.label} (${counts[c.id]})`, value: c.id }))
    ];
    let categoryChoice;
    try {
      categoryChoice = await runWithEscape(inquirer().select, {
        message: 'Browse by category:',
        choices: categoryChoices,
        pageSize: 20,
        theme: CLACK_THEME
      });
    } catch (err) {
      if (isInquirerCancel(err)) return;
      throw err;
    }
    if (categoryChoice !== '__all__') {
      filteredRegistry = registry.filter(p => p.category === categoryChoice);
    }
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
        ...filteredRegistry.map(p => ({
          name: `${installedSet.has(p.id) ? chalk.green('● ') : '  '}${p.name} (${p.id})`,
          value: p.id,
          description: (p.description || '').substring(0, 80)
        }))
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
  const { all: installed } = await getInstalledPlugins();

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

// One choice per installed (scope, plugin) pair; value is "<scope>:<id>".
function installedPluginChoices(registry, global, local) {
  const label = (id) => {
    const p = registry.find(item => item.id === id);
    return p ? `${p.name} (${id})` : id;
  };
  return [
    ...global.map(id => ({ name: `👤 [Global] ${label(id)}`, value: `user:${id}` })),
    ...local.map(id => ({ name: `📂 [Local] ${label(id)}`, value: `project:${id}` }))
  ];
}

function splitScopedValue(value) {
  const i = value.indexOf(':');
  return { scope: value.slice(0, i), id: value.slice(i + 1) };
}

function displayNameOf(registry, id) {
  const p = registry.find(item => item.id === id);
  return p ? p.name : id;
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
      results.fail.push(`${displayName}: ${err.message}`);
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
    message: `Reinstall ${V2_CYAN(total)} installed plugins from the local source cache?`
  });
  if (!confirmed || isCancel(confirmed)) return;

  const s = spinner();
  s.start(`Updating ${total} plugins...`);
  let res;
  try {
    res = await updateInstalledPlugins(resolveDeps(), { registry, installed: installedState });
  } catch (err) {
    s.stop(`Update failed: ${err.message}`);
    await pressEnter();
    return;
  }
  s.stop(`Updated ${res.updated.length} plugins, ${res.failed.length} failed.`);

  const scopeTag = (scope) => (scope === 'user' ? 'Global' : 'Local');
  if (res.updated.length > 0) {
    note(res.updated.map(u => `${displayNameOf(registry, u.id)} (${scopeTag(u.scope)})`).join(', '), 'Updated');
  }
  if (res.skipped.length > 0) {
    note(res.skipped.map(u => `${u.id} (${scopeTag(u.scope)})`).join('\n'), 'Skipped (not in registry)');
  }
  if (res.failed.length > 0) {
    note(res.failed.map(f => f.error || `${f.id}: update failed`).join('\n'), 'Errors');
  }
  await pressEnter();
}

async function manageActivePlugins(registry) {
  const { spinner, note, confirm, isCancel } = clack();
  const { getInstalledPlugins, runWithEscape, uninstallPlugin, CLACK_THEME } = installer();

  while (true) {
    const installedState = await getInstalledPlugins();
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
          s.stop(`Failed: ${err.message}`);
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
      note(res.failed.map(f => `${f.name || f.id}: ${f.error}`).join('\n'), 'Sync Failures');
    } else {
      note('All sources synced successfully. The registry is fully updated!', 'Sync Success');
    }
  } catch (err) {
    s.stop(`Failed to rebuild registry: ${err.message}`);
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
    sources.forEach(src => {
      const status = src.enabled ? chalk.green('● Enabled') : chalk.gray('○ Disabled');
      const urlText = src.url === 'local' ? chalk.dim('(Local plugins/)') : chalk.dim(`(${src.url})`);
      console.log(` - ${chalk.cyan(src.name)} [${src.id}] : ${status} ${urlText}`);
    });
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
            name: src.name,
            value: src.id,
            checked: src.enabled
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
          validate: (val) => {
            if (!val) return 'ID is required.';
            if (!/^[a-z0-9-]+$/.test(val)) return 'Must be lowercase kebab-case.';
            if (sources.some(s => s.id === val)) return 'Source ID already exists.';
            return true;
          }
        });

        name = await runWithEscape(input, {
          message: 'Enter human-readable source name:',
          validate: (val) => (val ? true : 'Name is required.')
        });

        url = await runWithEscape(input, {
          message: 'Enter Git repository URL:',
          validate: (val) => {
            if (!val) return 'URL is required.';
            if (!val.startsWith('http://') && !val.startsWith('https://') && !val.startsWith('git@') && !val.startsWith('git+https://')) {
              return 'Must be a valid HTTP/HTTPS or SSH git URL.';
            }
            return true;
          }
        });
      } catch (err) {
        continue;
      }

      sources.push({ id, name, url, enabled: true });
      await saveSources(sources);
      note(`Added source "${name}". Run 'Sync & Rebuild Registry' to index it.`, 'Sources');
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
            ...customSources.map(s => ({ name: s.name, value: s.id })),
            { name: '⬅️ Go back', value: 'back' }
          ],
          theme: CLACK_THEME
        });
      } catch (err) {
        continue;
      }

      if (selectedId && selectedId !== 'back') {
        const confirmed = await confirm({
          message: `Are you sure you want to remove the source "${selectedId}"? This will not delete its local cache.`
        });
        if (confirmed && !isCancel(confirmed)) {
          const updatedSources = sources.filter(s => s.id !== selectedId);
          await saveSources(updatedSources);
          note(`Removed source "${selectedId}".`, 'Sources');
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
    await fs.ensureDir(LOCAL_PLUGIN_DIR);
    await fs.ensureDir(LOCAL_SKILLS_DIR);
    await migrateLegacySkills();
  } catch (err) {
    console.warn(chalk.yellow(`\nWarning: Cannot access target directories or migrate old skills.\nGlobal: ${GLOBAL_PLUGIN_DIR}\nLocal: ${LOCAL_PLUGIN_DIR}\nReason: ${err.message}\n`));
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
      console.error(chalk.red('\nError:'), err.message);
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
      console.error(chalk.red('\nFatal Error:'), err.message);
      process.exit(1);
    }
  );
}

module.exports = { main };
