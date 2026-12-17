<h1 align="center">antigravity-cli Plugin Manager (ag-plugin)</h1>

<p align="center">
  <b>Install agent skills from public open-source repositories.</b>
</p>

<p align="center">
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-emerald.svg" alt="License: MIT"></a>
  <a href="https://antigravity.google"><img src="https://img.shields.io/badge/Antigravity-2.0-blueviolet" alt="Antigravity"></a>
  <a href="https://www.npmjs.com/package/@beidawuli/antigravity-plugin-manager"><img src="https://img.shields.io/badge/npm-v3.4.0-blue.svg" alt="npm version"></a>
  <a href="https://github.com/AI-Safeter/antigravity-cli-plugin/actions/workflows/ci.yml"><img src="https://github.com/AI-Safeter/antigravity-cli-plugin/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>


`ag-plugin` is a CLI plugin manager for `antigravity-cli`. It indexes 306 agent skills across 16 categories: 269 from 12 public open-source repositories plus 37 bundled with this package. The dashboard has four actions: browse by category, fuzzy-search by keyword, list and uninstall what you have, and add or sync upstream sources. The same operations are available as plain commands (`ag-plugin install`, `ag-plugin search --json`, ...) for scripts and CI. Skill content stays at its upstream source; the manager indexes it and routes installs.

## Prerequisites

- [Node.js](https://nodejs.org/en/download/) 20.19+, 22.13+, or 23.5 and later (npm is included).
- [git](https://git-scm.com/downloads), to clone upstream skill repositories. Bundled skills install without it.
- Network access the first time you install a skill from an upstream source or run a sync. Browsing, searching and installing bundled skills work offline.

## Quick Start

```bash
# Run without installing
npx @beidawuli/antigravity-plugin-manager

# Or install globally
npm install -g @beidawuli/antigravity-plugin-manager
ag-plugin
```

The first run reads the registry that ships with the package, so the catalog is available immediately. Upstream repositories are shallow-cloned into `~/.antigravity/cache/sources/` when you install a skill from them or run a sync; a sync also writes a refreshed registry to `~/.antigravity/registry.json`.

### Upgrading from 3.3.x

- The first run after the upgrade refreshes your catalog (`~/.antigravity/registry.json`) from the one shipped in the package, without network access, so new and re-pointed skills appear right away. Skills from your custom sources are kept. Run `ag-plugin sync` to pull the latest upstream content.
- The `antigravity-awesome-skills` source is disabled once, because it added a clone but no catalog entries (see [Upstream sources](#upstream-sources)). One-time migrations like this are recorded in `~/.antigravity/state.json`.
- If you installed skills with project scope from your home directory in 3.3.1, their runtime copies went to `~/.agents/skills/`. `ag-plugin uninstall <id>`, run from your home directory, now removes that leftover copy too, as long as its SKILL.md still matches the installed one.

## Interface

The dashboard is the entry point. The footer line shows the current catalog size.

![Main Menu](images/main_menu.png)

**Browse by category** scopes the list to one category: the 16 of the shipped catalog, plus **Custom Sources** once you have added a source of your own. Each entry shows the count of skills it contains so you can size the pick before opening it.

![Browse by Category](images/browse_categories.png)

**Search** ranks matches in tiers as you type. First come skills whose name, or the last segment of their ID, is the query (`pdf` for `claude-skills-official--skills--pdf`; the source prefix of an ID does not count here); then skills whose name or last ID segment starts with it; then skills that match every query word; and, for multi-word queries, skills that match only some of the words. A query word matches at the start of a word in the name, ID, description, or category, or as a word stem or a corrected typo (`dokcer` finds Docker); words of one or two letters only match at the start of a word, and a skill whose name starts with them (`do` for docker) ranks right after skills that have them as a whole word in their name. Within a tier, a match in the name ranks above one in the description, which ranks above the category. `ag-plugin search` on the command line uses the same ranking, so both list results in the same order. The preview shows the full SKILL.md, for upstream skills as well as bundled ones. Non-ASCII queries work, Korean queries typed without spaces also match names written with spaces, and wide CJK characters are laid out correctly. Use PageUp/PageDown and Home/End to move through long result lists and Ctrl+U to clear the query; the list resizes to fit the terminal and switches to a compact layout when the terminal is short or narrow. Pasting text into the query only types it; it never toggles items.

![Search Plugins](images/search_plugins.png)

**Installed Plugins** lists what you've installed in either scope, with `[Global]` (`~/.antigravity/plugins/`) and `[Local]` (`./.antigravity/plugins/`) labels. Pick a plugin to uninstall it: ag-plugin deletes its folder in `plugins/` and its runtime copy. Skill folders that exist only in a runtime skills directory (`./.agents/skills/` or `~/.gemini/antigravity-cli/skills/`), such as ones you wrote by hand or installed with another tool, are never touched (see [Install locations](#install-locations)).

![Installed Plugins](images/installed_plugins.png)

**Manage Skill Sources** lists every upstream repository, its enable state, and its URL. From this view you can sync (clone or pull the latest from each enabled source and rebuild the registry), toggle a source, or add a custom Git URL (see [Managing sources](#managing-sources) for the accepted forms).

![Manage Sources](images/manage_sources.png)

## Command-line usage

Run `ag-plugin` with no arguments for the dashboard. Pass a command to run one operation without prompts:

```text
ag-plugin                                   interactive dashboard
ag-plugin list [--installed] [--category <id>] [--source <id>] [--json]
ag-plugin search <query...> [--limit <n>] [--json]
ag-plugin info <id> [--json]
ag-plugin install <id...> [-g|--global] [-p|--project] [--json]
ag-plugin uninstall <id...> [-g|--global] [-p|--project] [--json]
ag-plugin update [--sync] [--json]
ag-plugin sync [--concurrency <n>] [--json]
ag-plugin categories [--json]
ag-plugin sources [--json]
ag-plugin help [command]                    also: -h, --help, <command> --help
ag-plugin --version                         also: -v
```

| Command | What it does |
|---|---|
| `list` | List registry entries. `--installed` shows only installed plugins; `--category` and `--source` filter by the IDs that `categories` and `sources` print (`--source` accepts any configured source, including custom ones). |
| `search` | Ranked fuzzy search over name, ID, description, and category, with the same ranking as the dashboard's search screen. `--limit` caps the number of results. |
| `info` | Metadata, install state, and SKILL.md of one plugin. |
| `install` | Install one or more plugins. Project scope by default; `-g`/`--global` installs to user scope. In your home directory, where both scopes share one `plugins/` directory, `-g` is required. An ID whose runtime skill folder already exists without having been installed by ag-plugin fails instead of overwriting it (see [Install locations](#install-locations)). |
| `uninstall` | Remove installed plugins: their folder in `plugins/` and its runtime copy. Without `-g` or `-p` it removes them from every scope where they are installed. Folders that exist only in a runtime skills directory are never touched, and IDs containing path separators are rejected. |
| `update` | Reinstall installed plugins from the latest local cache. `--sync` pulls the sources first. A plugin whose reinstall fails keeps its previous version. |
| `sync` | Clone or pull every enabled source in parallel (4 at a time by default) and rebuild the registry. |
| `categories`, `sources` | List categories with counts, and configured sources with their state. |

Options go after the command name (`ag-plugin install -g <id>`, not `ag-plugin -g install <id>`).

**Output and exit codes.** With `--json`, a command prints exactly one JSON document to stdout and nothing else, so the output can be piped straight into `jq`; this includes `--help` and `--version`. Control characters from upstream text, including C1 and bidirectional-text controls, are escaped in the JSON. Without `--json`, results go to stdout and progress or warnings go to stderr. Colors are turned off when output is not a terminal, when `NO_COLOR` is set, or with `FORCE_COLOR=0` or `TERM=dumb`. Exit codes are `0` for success, `1` when the operation failed (for example an unknown plugin ID or a failed clone), and `2` for a usage error, including help for an unknown command (`ag-plugin --help nope`). Running `ag-plugin` with no arguments outside a terminal prints the help and exits `2` instead of waiting for input.

### Examples

Install two skills for every project (user scope):

```bash
ag-plugin install -g systematic-debugging claude-skills-official--skills--pdf
```

Search and post-process the results with `jq` (the JSON output has the shape `{ query, count, results }`):

```bash
ag-plugin search docker --limit 5 --json | jq -r '.results[] | "\(.id)\t\(.name)"'
```

Pull the latest upstream content and refresh everything you have installed:

```bash
ag-plugin update --sync
```

Provision skills in CI or a dev container, keeping the manager's state out of the real home directory and failing the job if anything goes wrong:

```bash
export AG_PLUGIN_HOME="$RUNNER_TEMP/ag-plugin"   # any writable directory
npx --yes @beidawuli/antigravity-plugin-manager@3.4.0 install react-best-practices systematic-debugging --json
```

The skills land in `./.agents/skills/` of the working directory, where antigravity-cli picks them up for that project.

## Install locations

| Scope | Flag | Install record | Runtime copy (read by antigravity-cli) |
|---|---|---|---|
| Project (default) | `-p`, `--project` | `./.antigravity/plugins/<id>` | `./.agents/skills/<id>` |
| User (global) | `-g`, `--global` | `~/.antigravity/plugins/<id>` | `~/.gemini/antigravity-cli/skills/<id>` |

Project-scope paths are relative to the directory you run `ag-plugin` in. The `plugins/` directory is ag-plugin's record of what is installed: install writes the record and the runtime copy, and uninstall removes both. A runtime skill folder without a record, for example one you wrote by hand or installed with another tool, is never overwritten or deleted; installing that ID fails with "… exists but was not installed by ag-plugin; move or remove it first". A folder you put into `plugins/` yourself, on the other hand, counts as installed, and uninstall deletes it together with its runtime copy.

Run from your home directory, the project-scope record `./.antigravity/plugins` is the user-scope one, `~/.antigravity/plugins`, while the runtime copies would go to different directories (`~/.agents/skills` and `~/.gemini/antigravity-cli/skills`). So there, `ag-plugin install` requires `-g` and exits with code `2` without it, and the dashboard only offers user scope. This also applies when you reach your home directory through a symbolic link.

Installs and updates are transactional: the new copy is prepared first and only then replaces the old one. A failed reinstall or update keeps the previous version, and an install that is refused leaves no partial files behind.

The manager's own state lives under `~/.antigravity/`: `registry.json` (the catalog), `sources.json` (your source list), `state.json` (which one-time upgrade migrations have run), and `cache/sources/<source-id>/` (shallow clones of upstream repositories).

## Environment variables

| Variable | Default | Effect |
|---|---|---|
| `AG_PLUGIN_HOME` | `~/.antigravity` | Replaces the manager's home: registry, sources, migration state, source cache, and user-scope `plugins/`. |
| `AG_PLUGIN_SKILLS_DIR` | `~/.gemini/antigravity-cli/skills` | Replaces the user-scope runtime skills directory. |
| `AG_PLUGIN_GIT_TIMEOUT_MS` | `3600000` (60 minutes) | Upper limit for one git clone or pull, in milliseconds. `0`, or a value above `2147483647` (about 24.8 days), means no limit. Stalled HTTP(S) transfers are aborted much earlier by git's low-speed detection; `ssh://` and `git://` transfers are bounded only by this limit. |
| `NO_COLOR` | unset | Any non-empty value disables colored output. `FORCE_COLOR=0` and `TERM=dumb` do the same. |

Relative paths are resolved against the current directory. Setting both `AG_PLUGIN_HOME` and `AG_PLUGIN_SKILLS_DIR` to temporary directories gives you a sandbox that never touches your real installation, which is how the test suite and CI run.

## What's inside


| Category | Count | | Category | Count |
|---|---:|---|---|---:|
| Workflow & Process | 83 | | Backend & APIs | 13 |
| Mobile, Desktop & Game | 29 | | Architecture & Patterns | 12 |
| Testing & Quality | 26 | | Data Engineering | 11 |
| DevOps & Infrastructure | 19 | | Vendor Integrations | 11 |
| Languages | 17 | | AI, ML & Agents | 10 |
| Scientific Computing | 17 | | Documents & Creative | 10 |
| Frontend & UI | 16 | | Build & Tooling | 9 |
| Databases & Storage | 14 | | Security & Compliance | 9 |
| | | | **Total** | **306** |

## Upstream sources

Each skill comes from one of these public repositories. The manager doesn't modify upstream content; it copies the original SKILL.md (or, for awesome-cursorrules, the original `.mdc` file plus a generated wrapper) into your plugins directory at install time. Each upstream repo retains its own license.


| Source | Skills | URL |
|---|---:|---|
| TerminalSkills / skills | 60 | https://github.com/TerminalSkills/skills |
| PatrickJS / awesome-cursorrules | 46 | https://github.com/PatrickJS/awesome-cursorrules |
| Local (this repo) | 37 | — |
| quodsoler / unreal-engine-skills | 27 | https://github.com/quodsoler/unreal-engine-skills |
| addyosmani / agent-skills | 23 | https://github.com/addyosmani/agent-skills |
| mattpocock / skills | 22 | https://github.com/mattpocock/skills |
| EveryInc / compound-engineering-plugin | 20 | https://github.com/EveryInc/compound-engineering-plugin |
| wshobson / agents | 19 | https://github.com/wshobson/agents |
| K-Dense-AI / scientific-agent-skills | 18 | https://github.com/K-Dense-AI/scientific-agent-skills |
| anthropics / skills | 15 | https://github.com/anthropics/skills |
| obra / superpowers | 14 | https://github.com/obra/superpowers |
| anthropics / claude-plugins-official | 4 | https://github.com/anthropics/claude-plugins-official |
| alirezarezvani / claude-skills | 1 | https://github.com/alirezarezvani/claude-skills |

One more builtin source, [sickn33 / antigravity-awesome-skills](https://github.com/sickn33/antigravity-awesome-skills), is listed but disabled by default: none of its skills are assigned a category yet, so enabling it adds a clone without adding catalog entries. If you upgrade from an earlier version where it was enabled, it is disabled once automatically. You can turn it on again from **Manage Skill Sources**, and that choice is kept on later upgrades.

## Managing sources

The **Manage Skill Sources** menu lets you enable or disable a source, add a custom Git repository, or sync (pull latest and rebuild the registry). From the command line, `ag-plugin sources` shows the current list and `ag-plugin sync` performs the sync. Custom sources you add are stored in `~/.antigravity/sources.json` and persist across upgrades; builtin sources added in a new release are merged into your list automatically.

Every skill in a custom source (each folder with a `SKILL.md`) is indexed when the source is synced, under the **Custom Sources** category (`ag-plugin list --category custom`) unless the shipped `categories.json` assigns it another category. Builtin sources work differently: only their skills with a category assignment are in the catalog.

A custom source URL must use `https://` (recommended), `http://`, `ssh://`, `git://` or `file://`, or the scp-like form `git@host:owner/repo.git`. `http://` and `git://` are neither encrypted nor authenticated, so prefer `https://` or ssh. Git remote helpers such as `ext::` are rejected, because they can run arbitrary commands.

Sync follows upstream changes: a URL rewritten by your git `url.<base>.insteadOf` settings no longer forces a fresh clone, and when a repository switches its default branch, sync switches with it. When a skill was re-pointed to a new upstream location in a release and your cache predates that move, installing it refreshes the cache automatically.

## How it works

1. `sources.json` lists upstream repos and their format (SKILL.md folders or `.mdc` single-files).
2. Sync clones or pulls each enabled source into `~/.antigravity/cache/sources/`, several in parallel. Each clone is made in a temporary directory and renamed into place, so an interrupted sync never leaves a half-cloned source. The registry generator then recursively finds skills and writes `registry.json` (metadata only, in a stable order).
3. `categories.json` decides which skills ship and where they live in the UI. A skill of a builtin source that is not listed in `categories.json` is filtered out at registry-build time; skills of custom sources default to the **Custom Sources** category.
4. Install copies the upstream skill folder into your user-global or project-local `plugins/` directory and the matching runtime skills directory. A single `.mdc` file is installed together with a generated `SKILL.md` that has valid YAML frontmatter. Upstream repositories are untrusted: install and preview never read outside the cached repository, even through symbolic links inside it, and escape sequences in upstream text are stripped before anything is printed to the terminal, in the CLI and the dashboard alike.

## Troubleshooting

**`git` is not installed.** Syncing and installing skills from upstream sources run `git clone`/`git pull`, so `git` must be on your `PATH`. Bundled skills (source `local`) install without it. Install git, then run `ag-plugin sync`.

**A source fails with an authentication or "repository not found" error.** Git runs with `GIT_TERMINAL_PROMPT=0`, and ssh runs with `BatchMode=yes` unless you configured your own ssh command (`GIT_SSH_COMMAND`, `GIT_SSH`, or git's `core.sshCommand`, which ag-plugin then uses unchanged). So a private, renamed, or deleted repository fails immediately instead of waiting for a password or passphrase prompt you can't see; with your own ssh command, add `-o BatchMode=yes` to it to keep that behavior. For a custom source, use a URL that works non-interactively (`git ls-remote <url>` should succeed without prompting, for example through a credential helper or an SSH key), or disable the source in **Manage Skill Sources**.

**Offline, or the first sync has not run.** Until a sync runs, the catalog comes from the registry shipped with the package, so `list`, `search`, `info`, and bundled-skill installs work without network. Installing an upstream skill needs network once to clone its source; after that it is served from the cache. An interrupted sync never leaves a half-cloned source behind, so you can simply run `ag-plugin sync` again once you are back online.

**"require() of ES Module … not supported" when the dashboard starts.** Your Node.js is too old to load the dashboard's ESM-only dependencies. Upgrade Node.js to 20.19+, 22.13+, or 23.5 or later (`node --version` shows what you have). Node.js 22.12 and 23.0 to 23.4 start the dashboard but print an `ExperimentalWarning`; upgrading removes it.

**A sync or install stops with a timeout.** An HTTP(S) transfer that stalls is aborted early; a slow but progressing one, and any `ssh://` or `git://` transfer, may run up to 60 minutes. For very large repositories on a slow connection, raise the limit with `AG_PLUGIN_GIT_TIMEOUT_MS` (in milliseconds, `0` for no limit) and run `ag-plugin sync` again.

**`ag-plugin` prints help and exits with code 2 in a script.** Without arguments it only starts the dashboard in an interactive terminal. Pass a command, for example `ag-plugin list --json`.

**Installed skills don't show up in antigravity-cli.** Project-scope installs go to `./.agents/skills/` of the directory you ran the command in. Check `ag-plugin list --installed`, or reinstall with `-g` to make a skill available everywhere.

## Contributing

You can contribute in three ways:

1. Suggest a new upstream source by opening an issue with the repo URL and what it adds.
2. Add a category assignment in `categories.json` to surface skills already in cached upstream repos.
3. Author a local skill following the SKILL.md format described in [CONTRIBUTING.md](CONTRIBUTING.md).

Run `npm test` and `npm run validate` (or `npm run ci` for both) before opening a PR. Release notes are in [CHANGELOG.md](CHANGELOG.md).

## License

The tooling is MIT-licensed (see [LICENSE](LICENSE)). Skills themselves remain under their respective upstream licenses, which are preserved at install time.
