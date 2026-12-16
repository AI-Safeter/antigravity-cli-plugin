// "Did you mean ...?" helpers shared by the argument parser (commands, flags)
// and the commands themselves (plugin ids, categories, sources).

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}

// Closest candidates by edit distance (plus prefix matches), best first.
function closest(input, candidates, { max = 3, maxDistance } = {}) {
  const needle = String(input || '').toLowerCase();
  if (!needle) return [];
  const limit = maxDistance !== undefined ? maxDistance : Math.max(2, Math.floor(needle.length / 3));
  return [...new Set(candidates)]
    .map(candidate => {
      const lower = String(candidate).toLowerCase();
      const distance = lower.startsWith(needle) ? 0.5 : levenshtein(needle, lower);
      return { candidate, distance };
    })
    .filter(({ distance }) => distance <= limit)
    .sort((a, b) => a.distance - b.distance || String(a.candidate).localeCompare(String(b.candidate)))
    .slice(0, max)
    .map(({ candidate }) => candidate);
}

// Plugin ids are long and namespaced (`<source>--<path>--<name>`), so plain
// edit distance is not enough: also match the trailing segment, names, and a
// fuzzy search over id/name.
function suggestPluginIds(input, registry, { max = 3 } = {}) {
  const needle = String(input || '').toLowerCase();
  if (!needle || !Array.isArray(registry) || registry.length === 0) return [];

  const out = [];
  const push = id => { if (!out.includes(id)) out.push(id); };

  for (const p of registry) {
    const id = String(p.id).toLowerCase();
    const name = String(p.name || '').toLowerCase();
    if (id.endsWith(`--${needle}`) || name === needle) push(p.id);
  }
  closest(needle, registry.map(p => p.id), { max }).forEach(push);

  if (out.length < max) {
    const Fuse = require('fuse.js');
    const fuse = new Fuse(registry, { keys: ['id', 'name'], threshold: 0.35, ignoreLocation: true });
    fuse.search(needle, { limit: max }).forEach(r => push(r.item.id));
  }
  return out.slice(0, max);
}

module.exports = { levenshtein, closest, suggestPluginIds };
