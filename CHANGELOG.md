# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [3.4.0] - 2026-12-16

### Added

- Non-interactive command-line interface alongside the interactive dashboard:
  `list`, `search`, `info`, `install`, `uninstall`, `update`, `sync`,
  `categories`, `sources`, `help` and `--version`. See "Command-line usage" in
  the README.
  - `--json` on every command prints exactly one JSON document to stdout.
  - Exit codes: `0` success, `1` operation failed, `2` usage error.
  - `--help` and `--version` honor `--json` too.
  - `install` defaults to project scope; `-g`/`--global` installs to user scope.
    `uninstall` without a scope flag removes the skill from every scope it is
    installed in.
  - Run from the home directory, project scope would be the same directories
    as user scope, so `install` requires `-g` there (exit `2` otherwise) and
    the dashboard only offers user scope.
  - `list --source` accepts any configured source, including custom ones.
  - `update` reinstalls installed plugins from the latest cache; `update --sync`
    pulls the sources first.
  - Running `ag-plugin` with no arguments and no TTY prints help and exits `2`
    instead of waiting for input.
  - `NO_COLOR` is honored.
- Environment variables `AG_PLUGIN_HOME` (replaces `~/.antigravity`: registry,
  sources, cache and user-scope plugins) and `AG_PLUGIN_SKILLS_DIR` (replaces the
  user-scope runtime skills directory), for sandboxes, CI and tests.
- Environment variable `AG_PLUGIN_GIT_TIMEOUT_MS`: overall limit for one git
  clone or pull (default 60 minutes, `0` disables it).
- Search screen: PageUp/PageDown/Home/End navigation, Ctrl+U clears the query,
  and the list adapts to the terminal height, with a compact layout for short
  terminals.
- `npm run validate` checks for duplicate registry ids, unknown categories,
  bundled skills without a category assignment and `sources.json` schema
  errors, and warns about stale category assignments when source caches exist.
  It also checks offline that `registry.json` and `categories.json` agree for
  upstream skills: every registry entry needs an assignment with the same
  category, and every assignment of an enabled source needs a registry entry
  (assignments of disabled or unknown sources are warnings).
- `npm run new-skill` asks for a category, writes the `categories.json`
  assignment and updates `registry.json` offline. It also accepts
  `--id`, `--name`, `--description` and `--category` for non-interactive use.
- Catalog: `mattpocock-skills--skills--productivity--grilling`, the skill that
  `grill-me`, `grill-with-docs`, `triage` and `improve-codebase-architecture`
  now delegate to.
- GitHub Actions CI (tests, validation, package contents check and a smoke test
  of the packed CLI), `CONTRIBUTING.md`, this changelog, `.editorconfig`, and
  the `test:watch` and `ci` npm scripts.
- `setup.sh --with-tests`; the script now checks for a supported Node.js
  version and that git is installed before installing.

### Changed

- Source sync runs in parallel (default concurrency 4, `sync --concurrency <n>`)
  and no longer blocks the UI.
- Clones are atomic (cloned into a temporary directory, then renamed), so an
  interrupted sync never leaves a half-cloned source behind.
- `sources.json` and `registry.json` are written atomically.
- Git runs with `GIT_TERMINAL_PROMPT=0` and ssh in `BatchMode`, so private or
  missing repositories fail fast instead of waiting for a hidden credential or
  passphrase prompt.
- Stalled git transfers are aborted by git's low-speed detection; slow but
  progressing clones and pulls may run up to 60 minutes
  (`AG_PLUGIN_GIT_TIMEOUT_MS`).
- Sync follows URL rewrites from git `insteadOf` settings without re-cloning,
  and follows an upstream repository's default-branch changes. Installing a
  skill that was re-pointed to a new upstream location refreshes a stale cache
  automatically.
- Reinstall and update are transactional: a failed reinstall keeps the
  previous version, and a refused install leaves no partial files.
- Registry ordering is deterministic.
- Upgrading users automatically receive newly added builtin sources.
- Search ranking is weighted: name, then id, then description, then category.
  It tolerates typos, handles multi-word queries and drops weak, noisy matches.
  `ag-plugin search` and the search screen share one ranking.
- The search screen shows the full SKILL.md preview for remote skills too, and
  its layout accounts for double-width (CJK) characters.
- The `antigravity-awesome-skills` source is disabled by default. It contributed
  no indexed skills but was cloned on every first run. Upgrading users have it
  disabled once, automatically; it can be enabled again from **Manage Skill
  Sources**, and that choice sticks.
- Custom source URLs must be `https://`, `ssh://`, `git://`, `file://` or
  `git@host:owner/repo.git`; git remote helpers such as `ext::` are rejected.
- Catalog: `compound-engineering-plugin--skills--ce-compound-refresh` was
  removed; upstream it is now a deprecated alias of `ce-compound`, which is
  already in the catalog.
- `package.json` declares `engines.node` as `^20.19.0 || >=22.12.0`, the
  versions that can load the CLI's ESM-only prompt dependencies.

### Fixed

- Unknown plugin ids passed to install are reported as failures instead of being
  skipped silently.
- Installs of single-file (`.mdc`) skills write a generated `SKILL.md` with valid
  YAML frontmatter.
- Duplicate registry ids are rejected.
- Search input accepts Unicode text (for example Korean), and pasting text
  into the query no longer toggles items.
- `uninstall` only removes plugins that ag-plugin installed, never folders
  created by hand, and rejects ids that contain path separators.
- 82 category assignments pointed at skills that had moved or been removed
  upstream, so rebuilding the registry silently dropped them. They are
  re-pointed to the new locations (or removed when the skill is gone); the
  registry now has 306 skills and every assignment resolves.
- Cursor rules whose frontmatter is not strict YAML (for example an unquoted
  `globs: **/*`) kept a placeholder description; frontmatter parsing now falls
  back to per-key parsing, so all of them show their real description.
- A duplicate registry entry (`awesome-cursorrules--vercel-deployment`) was
  removed.
- `npm run new-skill` created skills that never reached the registry (no
  category assignment) and cloned every remote source to do so. It now also
  rejects a display name already used by a bundled skill (trimmed,
  case-insensitive), which `npm run validate` would reject.
- `npm run validate` parsed SKILL.md frontmatter differently from
  `npm run registry` and reported mismatches that regenerating could not fix
  (block scalars such as `description: >`, padded quoted names, `---` inside a
  value). Both now use the same parser.

### Security

- Symbolic links to directories inside an upstream repository can no longer
  make install or preview read files outside the source cache.
- Escape sequences in upstream text (names, descriptions, SKILL.md content) are
  stripped from all terminal output, in the CLI and the dashboard.

## [3.3.1] - 2026-05-21

### Changed

- Renamed to Antigravity-CLI Plugin (`ag-plugin`). The GitHub repository moved
  to `AI-Safeter/antigravity-cli-plugin`; the npm package name is unchanged.

[Unreleased]: https://github.com/AI-Safeter/antigravity-cli-plugin/compare/v3.4.0...HEAD
[3.4.0]: https://github.com/AI-Safeter/antigravity-cli-plugin/compare/v3.3.1...v3.4.0
[3.3.1]: https://github.com/AI-Safeter/antigravity-cli-plugin/compare/v3.3.0...v3.3.1
