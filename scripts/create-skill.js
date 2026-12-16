// Scaffold a new bundled skill: plugins/<id>/SKILL.md, a categories.json
// assignment, and the matching local entry in registry.json. Works offline:
// it never clones remote sources or regenerates the whole registry.
//
//   npm run new-skill
//   npm run new-skill -- --id redis-caching --name "Redis Caching" \
//     --description "..." --category databases
//
// Missing flags are prompted for interactively.

const fs = require('fs');
const path = require('path');
const { parseArgs } = require('node:util');
const yaml = require('js-yaml');
const { readSkillMeta } = require('../src/core/frontmatter');

const DEFAULT_ROOT = path.join(__dirname, '..');
const DEFAULT_REPOSITORY = 'https://github.com/AI-Safeter/antigravity-cli-plugin';
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_DESCRIPTION = 200;

function readJsonFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return { raw, data: JSON.parse(raw) };
}

// Same layout the repo uses everywhere (2-space indent); keep whatever the
// file did about a trailing newline so diffs stay minimal.
function writeJsonFile(file, data, originalRaw) {
  const trailing = originalRaw && originalRaw.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + trailing, 'utf8');
}

function loadCategoryList(root) {
  const { data } = readJsonFile(path.join(root, 'categories.json'));
  const categories = Array.isArray(data && data.categories) ? data.categories : [];
  return [...categories].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity));
}

function repositoryUrl(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const repo = pkg && pkg.repository;
    const url = typeof repo === 'string' ? repo : repo && repo.url;
    if (url) return url.replace(/^git\+/, '').replace(/\.git$/, '');
  } catch (err) {
    // fall through to the default
  }
  return DEFAULT_REPOSITORY;
}

function validateId(id, root) {
  if (!id) return 'Skill ID is required.';
  if (!ID_RE.test(id)) {
    return 'Skill ID must be lowercase kebab-case (letters, numbers, single hyphens).';
  }
  if (fs.existsSync(path.join(root, 'plugins', id))) {
    return `A skill with ID "${id}" already exists.`;
  }
  return true;
}

// Display names of the bundled skills, read with the parser the registry
// generator and the validator use: Map<lowercased trimmed name, folder>.
function bundledSkillNames(root) {
  const names = new Map();
  const pluginsDir = path.join(root, 'plugins');
  let folders;
  try {
    folders = fs.readdirSync(pluginsDir).sort();
  } catch (err) {
    return names;
  }
  for (const folder of folders) {
    let content;
    try {
      content = fs.readFileSync(path.join(pluginsDir, folder, 'SKILL.md'), 'utf8');
    } catch (err) {
      continue;
    }
    const { name } = readSkillMeta(content);
    if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), folder);
  }
  return names;
}

// ag-plugin's own parser only ends the frontmatter at a line that is exactly
// '---', but simpler SKILL.md readers stop at the first '---' anywhere, so
// keep it out of the values we generate.
function validateName(name, root = DEFAULT_ROOT) {
  if (!name || !String(name).trim()) return 'Name is required.';
  if (String(name).includes('---')) return "Name must not contain '---'.";
  // `npm run validate` requires unique names (trimmed, case-insensitive).
  const owner = bundledSkillNames(root).get(String(name).trim().toLowerCase());
  if (owner) return `The name "${String(name).trim()}" is already used by plugins/${owner}. Choose a different name.`;
  return true;
}

function validateDescription(description) {
  if (!description || !String(description).trim()) return 'Description is required.';
  if (String(description).includes('---')) return "Description must not contain '---'.";
  if (description.length > MAX_DESCRIPTION) {
    return `Description should be concise (under ${MAX_DESCRIPTION} characters).`;
  }
  return true;
}

function validateCategory(category, root) {
  if (!category) return 'Category is required.';
  const ids = loadCategoryList(root).map(c => c.id);
  if (!ids.includes(category)) {
    return `Unknown category "${category}". Choose one of: ${ids.join(', ')}.`;
  }
  return true;
}

function renderSkillMarkdown({ name, description }) {
  const frontmatter = yaml.dump({ name, description }, { lineWidth: -1 });
  return `---
${frontmatter}---

# ${name}

Provide detailed, actionable instructions for the AI agent here.

## 📋 Capabilities & Objectives
- Summarize what the agent can achieve with this skill.
- Detail the constraints and expectations.

## ⚙️ Recommended Guidelines
- Specify exactly what files to look for.
- Guide the agent on what terminal commands to execute.
- Detail code patterns, error handling, and directory structures.

## 📝 Usage Examples
Provide clear before-and-after examples or code blocks.
`;
}

// Insert (or replace) the local entry where the generator would put it:
// local entries come first, sorted by id.
function upsertLocalEntry(plugins, entry) {
  const existing = plugins.findIndex(p => p && p.id === entry.id);
  if (existing !== -1) {
    plugins[existing] = entry;
    return;
  }
  const isLocal = p => p && (!p.source || p.source === 'local');
  let index = 0;
  while (index < plugins.length && isLocal(plugins[index]) && plugins[index].id < entry.id) {
    index++;
  }
  plugins.splice(index, 0, entry);
}

function createSkill({ root = DEFAULT_ROOT, id, name, description, category } = {}) {
  name = typeof name === 'string' ? name.trim() : name;
  description = typeof description === 'string' ? description.trim() : description;

  for (const check of [
    validateId(id, root),
    validateName(name, root),
    validateDescription(description),
    validateCategory(category, root)
  ]) {
    if (check !== true) throw new Error(check);
  }

  // Read and parse everything before touching the disk so a malformed JSON
  // file can't leave a half-created skill behind.
  const categoriesPath = path.join(root, 'categories.json');
  const registryPath = path.join(root, 'registry.json');
  const categoriesFile = readJsonFile(categoriesPath);
  const registryFile = fs.existsSync(registryPath)
    ? readJsonFile(registryPath)
    : { raw: '\n', data: { schemaVersion: 1, plugins: [] } };

  const registry = registryFile.data;
  const plugins = Array.isArray(registry) ? registry : registry && registry.plugins;
  if (!Array.isArray(plugins)) {
    throw new Error('registry.json is not an array and has no plugins[] field.');
  }
  if (!categoriesFile.data.assignments || typeof categoriesFile.data.assignments !== 'object') {
    categoriesFile.data.assignments = {};
  }

  const entry = {
    id,
    name,
    description,
    repository: repositoryUrl(root),
    type: 'skill',
    source: 'local',
    category
  };

  const skillDir = path.join(root, 'plugins', id);
  const skillFile = path.join(skillDir, 'SKILL.md');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(skillFile, renderSkillMarkdown({ name, description }), 'utf8');

  // New keys are appended; an existing key keeps its position.
  categoriesFile.data.assignments[id] = category;
  writeJsonFile(categoriesPath, categoriesFile.data, categoriesFile.raw);

  upsertLocalEntry(plugins, entry);
  writeJsonFile(registryPath, registry, registryFile.raw);

  return { skillFile, entry };
}

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      id: { type: 'string' },
      name: { type: 'string' },
      description: { type: 'string' },
      category: { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    },
    strict: true,
    allowPositionals: false
  });
  return { ...values };
}

async function promptMissing(values, root) {
  const answers = { ...values };

  // Fail fast on bad flags instead of prompting for the rest first.
  const validators = {
    id: (v) => validateId(v, root),
    name: (v) => validateName(v, root),
    description: validateDescription,
    category: (v) => validateCategory(v, root)
  };
  for (const [key, check] of Object.entries(validators)) {
    if (answers[key] === undefined) continue;
    const result = check(answers[key]);
    if (result !== true) throw new Error(`--${key}: ${result}`);
  }

  const needsPrompt = Object.keys(validators).some(k => answers[k] === undefined);
  if (!needsPrompt) return answers;

  // Loaded lazily so tests and fully non-interactive runs don't need a TTY.
  const { input, select } = require('@inquirer/prompts');

  if (answers.id === undefined) {
    answers.id = await input({
      message: 'Enter skill ID (lowercase kebab-case, e.g., redis-caching):',
      validate: (val) => validateId(val, root)
    });
  }
  if (answers.name === undefined) {
    answers.name = await input({
      message: 'Enter human-readable name (e.g., Redis Caching):',
      validate: (val) => validateName(val, root)
    });
  }
  if (answers.description === undefined) {
    answers.description = await input({
      message: 'Enter a single-sentence description of the skill:',
      validate: validateDescription
    });
  }
  if (answers.category === undefined) {
    answers.category = await select({
      message: 'Choose a category:',
      choices: loadCategoryList(root).map(c => ({ name: c.label || c.id, value: c.id }))
    });
  }
  return answers;
}

async function main(argv = process.argv.slice(2), root = DEFAULT_ROOT) {
  const chalk = require('chalk');
  const values = parseCliArgs(argv);
  if (values.help) {
    console.log('Usage: npm run new-skill -- [--id <id>] [--name <name>] [--description <text>] [--category <categoryId>]');
    return;
  }

  console.log(chalk.bold.hex('#8B5CF6')('\n🛸 antigravity-cli Skill Generator\n'));
  const answers = await promptMissing(values, root);
  const { entry } = createSkill({ root, ...answers });

  console.log(chalk.green(`\n✔ Created plugins/${entry.id}/SKILL.md`));
  console.log(chalk.green(`✔ Assigned "${entry.id}" to category "${entry.category}" in categories.json`));
  console.log(chalk.green('✔ Added the skill to registry.json'));
  console.log(chalk.bold.green(`\n🎉 Success! Your skill "${entry.name}" is registered and ready.`));
  console.log(chalk.gray('Next steps:'));
  console.log(`  1. Edit plugins/${entry.id}/SKILL.md to write your skill instructions.`);
  console.log(`  2. Run ${chalk.cyan('npm run validate')} to ensure everything is perfect.`);
  console.log(`  3. Start the dashboard with ${chalk.cyan('node src/ag-plugin-v2.js')} to preview it.`);
}

module.exports = { createSkill, renderSkillMarkdown, parseCliArgs };

if (require.main === module) {
  main().catch(err => {
    if (err && err.name === 'ExitPromptError') process.exit(130); // Ctrl+C in a prompt
    console.error(`\n❌ Error creating skill: ${err.message}`);
    process.exit(1);
  });
}
