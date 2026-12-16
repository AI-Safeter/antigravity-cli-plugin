# Contributing to ag-plugin

Thanks for helping improve `ag-plugin`, the plugin manager for `antigravity-cli`. This guide covers the development setup, adding a bundled skill, adding an upstream source, regenerating the registry, and what to check before opening a pull request.

## Development setup

You need Node.js 20.19+, 22.13+, or 23.5 or later, and git.

```bash
git clone https://github.com/<your-user>/antigravity-cli-plugin.git
cd antigravity-cli-plugin
npm ci                 # or ./setup.sh, which also checks your Node.js version and that git is installed
npm test               # unit tests (vitest); npm run test:watch to re-run on change
npm run validate       # static checks on skills, registry, categories, and sources
npm run ci             # npm test + npm run validate, as CI runs them
```

Run the CLI from your checkout with `node src/ag-plugin-v2.js` (dashboard) or `node src/ag-plugin-v2.js <command>`. To put your checkout on the `PATH` as `ag-plugin`, run `npm link` (use `sudo npm link` only if that fails with a permissions error).

### Repository layout

| Path | Contents |
|---|---|
| `src/` | The CLI: entry point `ag-plugin-v2.js` (dashboard), `cli/` (non-interactive commands and output), `core/` (shared engine: paths, sources and sync, git, registry, search), `ui/` (search screen and terminal text helpers), `utils/installer.js` (install, update, uninstall). |
| `scripts/` | `update-registry.js` (`npm run registry`), `validate-plugin.js` (`npm run validate`), `create-skill.js` (`npm run new-skill`). |
| `plugins/<id>/SKILL.md` | Bundled skills, shipped inside the npm package. |
| `sources.json` | Builtin upstream sources. |
| `categories.json` | Category definitions and the skill-to-category assignments that decide what is in the catalog. |
| `curated-skills.json` | Optional name/description overrides for upstream SKILL.md folder skills. |
| `registry.json` | The generated catalog shipped with the package. Do not edit it by hand. |

### Testing in a sandbox

`ag-plugin` normally reads and writes `~/.antigravity/` and `~/.gemini/antigravity-cli/skills/`. Point it at throwaway directories to try changes without touching your real installation:

```bash
export AG_PLUGIN_HOME="$(mktemp -d)"                      # registry, sources, cache, user-scope plugins
export AG_PLUGIN_SKILLS_DIR="$AG_PLUGIN_HOME/runtime-skills"  # user-scope runtime skills
checkout="$PWD"
cd "$(mktemp -d)"                                          # project scope writes into the current directory

node "$checkout/src/ag-plugin-v2.js" install angular --json
node "$checkout/src/ag-plugin-v2.js" install -g angular --json
node "$checkout/src/ag-plugin-v2.js" list --installed
```

Both variables are read once, when `src/core/paths.js` is first loaded. Tests that need a sandbox must set them before requiring any module that loads it. Tests live next to the code as `*.test.js` and are never published.

## Adding a bundled skill

Bundled skills live in `plugins/<id>/SKILL.md` and ship with the package. The scaffolder does all the bookkeeping:

```bash
npm run new-skill
```

It asks for:

1. **Skill ID**: lowercase kebab-case, also the folder name (for example `redis-caching`).
2. **Display name**: human-readable (for example `Redis Caching`).
3. **Description**: one sentence, under 200 characters, saying what the skill does and when to use it.
4. **Category**: one of the category IDs in `categories.json` (`ag-plugin categories` lists them).

It then creates `plugins/<id>/SKILL.md` from a template, adds the `categories.json` assignment, and adds the entry to `registry.json`. No network access is needed. To skip the prompts, pass every value as a flag (note the `--` that hands the flags to the script):

```bash
npm run new-skill -- --id redis-caching --name "Redis Caching" \
  --description "Cache-aside, TTL, and invalidation patterns for Redis in Node.js services." \
  --category databases
```

### SKILL.md format

```markdown
---
name: Redis Caching
description: Cache-aside, TTL, and invalidation patterns for Redis in Node.js services.
---

# Redis Caching

Instructions for the agent: what to look for, which commands to run, which patterns to apply.
```

- The file must start with a YAML frontmatter block. `name` and `description` are required; the manager ignores other keys, so keep them to a minimum.
- `name` must be unique among bundled skills (compared trimmed and case-insensitively). `npm run new-skill` refuses a name that is already taken.
- The frontmatter ends at the first line that is exactly `---`. `npm run validate` reads it with the same parser as `npm run registry`, so values are compared after YAML parsing and trimming (block scalars such as `description: >` are fine).
- If you edit `name` or `description` later, the matching `registry.json` entry must change too. `npm run validate` reports any mismatch; `npm run registry` regenerates the file.
- **English only.** `npm run validate` fails on SKILL.md files that contain non-English (currently Korean/Hangul) text. For a deliberate exception, such as a skill about Korean localization, run the validator with `AG_ALLOW_NON_ASCII=1` and explain why in the PR.

### Writing a good skill

- **No placeholders.** Replace every part of the template; no TODOs or half-written sections.
- **Actionable and specific.** Tell the agent which files to look at, which commands to run, and which code patterns to apply, rather than explaining concepts.
- **Scoped.** One skill, one job. Say in the description when the skill applies so the agent can pick it.

## Adding an upstream source

An upstream source is a public git repository of skills. The manager indexes it; the content stays upstream and is copied to the user's machine at install time.

### 1. Add the source to `sources.json`

```json
{
  "id": "example-skills",
  "name": "Example Skills (owner)",
  "url": "https://github.com/owner/example-skills",
  "enabled": true,
  "builtin": true
}
```

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Unique, lowercase kebab-case (`^[a-z0-9][a-z0-9-]*$`). Used as the cache directory name and as the prefix of every skill ID from this source, so it must not change after release. |
| `name` | yes | Display name in **Manage Skill Sources**. |
| `url` | yes | Git URL that clones without credentials (git runs with `GIT_TERMINAL_PROMPT=0`, so anything that needs a password fails). |
| `enabled` | yes | Whether the source is cloned and indexed by default. |
| `builtin` | yes | `true` for sources shipped in this file. Builtin sources can be disabled but not removed, and new builtin sources are added to existing users' source lists on upgrade. |
| `format` | no | `"mdc"` for repositories of single-file Cursor rules (`*.mdc`). Omit for SKILL.md folders. |

The special source `local` (`"url": "local"`) is the bundled `plugins/` folder.

### 2. Clone it and find its skill IDs

`npm run registry` clones any missing source caches (see [Regenerating the registry](#regenerating-registryjson)). Until the new source has category assignments, none of its skills appear in the registry. Find candidates in the cache:

```bash
find "${AG_PLUGIN_HOME:-$HOME/.antigravity}/cache/sources/example-skills" -name SKILL.md
```

Skill IDs are derived from paths inside the repository:

- **SKILL.md folders**: `<sourceId>--<folder path relative to the repository root, with each / replaced by -->`, lowercased. Example: `skills/engineering/tdd/SKILL.md` in `mattpocock-skills` becomes `mattpocock-skills--skills--engineering--tdd`. The scan stops at the first folder that contains a SKILL.md and skips hidden folders (names starting with `.`), except `.gemini`, which is scanned on purpose because some repositories keep their skills in `.gemini/skills/`.
- **`.mdc` files** (`"format": "mdc"`): `<sourceId>--<file name without .mdc>`, with a trailing `-cursorrules-prompt-file`, `-cursorrules-pro`, or `-cursorrules` removed, lowercased. Examples: `rules/docker.mdc` becomes `awesome-cursorrules--docker`; `rules/angular-typescript-cursorrules-prompt-file.mdc` becomes `awesome-cursorrules--angular-typescript`.

### 3. Assign categories

Add each skill you want in the catalog to `assignments` in `categories.json`:

```json
"example-skills--skills--redis-caching": "databases"
```

Only assigned skills of builtin sources are included in the registry; the value must be one of the `categories[].id` entries. (Sources that users add themselves are indexed in full, under the `custom` category unless an assignment says otherwise, so `custom` normally has no assignments.) To override an upstream skill's display name or description, add it to `curated-skills.json`:

```json
"example-skills--skills--redis-caching": {
  "name": "Redis Caching",
  "description": "Cache-aside, TTL, and invalidation patterns for Redis."
}
```

Curation applies to SKILL.md folder skills of upstream sources only; for a bundled skill, edit its SKILL.md, and `.mdc` skills cannot be curated. Regenerate the registry after editing `curated-skills.json`.

### 4. Regenerate and validate

Run `npm run registry`, then `npm run validate`. Even without network or source caches, the validator checks that `registry.json` and `categories.json` agree: every registry entry needs an assignment with the same category, and every assignment of an enabled source needs a registry entry (if not, run `npm run registry`). Assignments of disabled or unknown sources only produce a warning. It also checks that every curated skill in `registry.json` has the name and description from `curated-skills.json`, and warns about curated IDs that are not in the registry (dead curation: re-point or remove them). With source caches present, it also warns about stale assignments (IDs that no longer match a skill in the cache, usually because the upstream repository moved a folder). Do not edit the skill, category, or source counts in `README.md` or `package.json`; maintainers update them at release.

## Regenerating `registry.json`

`registry.json` is generated; regenerate it whenever `sources.json`, `categories.json`, `curated-skills.json`, or a bundled skill's frontmatter changes:

```bash
npm run registry
```

This needs network access: it clones any enabled source that is not yet in the cache (`~/.antigravity/cache/sources/`, or `$AG_PLUGIN_HOME/cache/sources/`) and refuses to write the shipped registry while an enabled source's cache is missing or empty, so a partial catalog is never committed. To pull the latest upstream content before regenerating, run `node src/ag-plugin-v2.js sync` first.

The shipped registry is always built from the repository's `sources.json`, so your own custom sources never end up in it. Its content does come from the source caches, though, and `ag-plugin sync` only pulls the sources enabled in your own `sources.json`: a builtin source you disabled locally would be built from a stale cache. For a registry you intend to commit, use a dedicated home, where every builtin source is enabled:

```bash
export AG_PLUGIN_HOME="$HOME/.antigravity-dev"
node src/ag-plugin-v2.js sync
npm run registry
```

The output is ordered deterministically, so an unchanged catalog produces no diff. Review the diff of `registry.json` before committing.

## Code changes

- The project is plain CommonJS JavaScript. Please do not add runtime dependencies without discussing it in an issue first.
- Add or update tests next to the code you change (`*.test.js`, run with `npm test`). Tests must not touch the real home directory; use the sandbox variables above and temporary directories.
- Commands that support `--json` must print exactly one JSON document to stdout. Keep exit codes consistent: `0` success, `1` operation failed, `2` usage error.
- Note user-facing changes under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).

## Pull request checklist

- [ ] `npm test` passes.
- [ ] `npm run validate` passes without errors.
- [ ] `registry.json` is regenerated if bundled skills, `sources.json`, `categories.json`, or `curated-skills.json` changed.
- [ ] New skills are in English, have `name` and `description` frontmatter, and have a category assignment.
- [ ] New upstream sources are public, clone without credentials, and have a license that allows redistribution.
- [ ] Skill, category, and source counts in `README.md` and `package.json` are left unchanged.
- [ ] User-facing changes are noted in `CHANGELOG.md` under `[Unreleased]`.
- [ ] No new runtime dependencies (or they were agreed on in an issue).

CI runs the tests and the validator on every pull request, checks the list of files that would be published to npm, and smoke-tests the packed CLI.
