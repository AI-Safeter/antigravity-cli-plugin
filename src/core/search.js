// Plugin search ranking shared by the interactive search screen and the
// `ag-plugin search` command, so both return the same results in the same order.

const fs = require('fs');
const Fuse = require('fuse.js');
const { CATEGORIES_PATH } = require('./paths');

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

// Convenience wrapper: one index, many queries. `search(query)` returns the
// ranked plugins (all of them, in registry order, for an empty query).
function createSearcher(registry, { categoryLabels } = {}) {
  const items = Array.isArray(registry) ? registry : [];
  const fuse = buildFuse(items, categoryLabels || loadCategoryLabels());
  return {
    search(query) {
      return searchRegistry(fuse, items, query);
    }
  };
}

module.exports = {
  loadCategoryLabels,
  toLabelMap,
  getCategoryLabel,
  buildFuse,
  searchRegistry,
  createSearcher
};
