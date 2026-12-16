// Plugin search ranking shared by the interactive search screen and the
// `ag-plugin search` command, so both return the same results in the same order.
//
// Results come in tiers, best first:
//   0. exact   the query is the plugin's name, id or id leaf (the part after
//              the last "--"), ignoring case, spaces and punctuation
//   1. prefix  the name, id or leaf starts with the query
//   2. all     every query word matches (literally, by its stem, or as a
//              corrected typo) somewhere in name, id, description or category
//   3. some    multi-word queries only, as a fallback: plugins that match some
//              of the words at a word start, most words first, added only
//              until there are MAX_RESULTS_WITH_PARTIAL results
// Inside a tier, plugins are ordered by match quality (FIELD_SCORES): name or
// leaf beats description, which beats category and id source; a whole word
// beats a word prefix beats a match inside a word; earlier beats later.
//
// Typos are corrected only for query words that occur nowhere in the registry
// at a word start ("dokcer", "pyhton"): such a word is replaced by the nearest
// registry words by edit distance (adjacent swaps count as one edit). Words
// that do occur are never fuzzed, so "test" does not pull in "best", and
// "react" does not pull in "reach".
//
// The index is built once per registry; per-word scores are cached, so a
// keystroke costs one pass over the registry with plain string searches.

const fs = require('fs');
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

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

const MAX_FIELD_LENGTH = 2000; // longer names/descriptions are searched by their start
const MAX_QUERY_LENGTH = 200;
const MAX_QUERY_WORDS = 8;
const MAX_CACHED_WORDS = 256;
const MIN_FUZZY_LENGTH = 4; // shorter words are never typo-corrected
// Short words have many near neighbours ("reat": react, read, real, great...);
// below this length a corrected word only counts in names.
const MIN_FUZZY_DESCRIPTION_LENGTH = 6;
const MAX_FUZZY_LENGTH = 32;
const MAX_CORRECTIONS = 16;
const FUZZY_PENALTY = 1.5; // per edit
const MIN_PARTIAL_WORD_LENGTH = 3;
const MIN_PARTIAL_QUALITY = 2.5; // a word-start match in the description or better
const MAX_RESULTS_WITH_PARTIAL = 20;
const PHRASE_IN_TITLE_QUALITY = 7;
const EXACT_TITLE_QUALITY = 12;

// Quality of an occurrence by field and kind ([absent, inside a word, word
// prefix, whole word]). Title = name and id leaf; extra = category label/id
// and the source part of the id. A title occurrence at the very start of the
// field earns +1.
const FIELD_SCORES = {
  title: [0, 4.5, 7, 9],
  desc: [0, 1, 3, 4],
  extra: [0, 0.5, 2.5, 3]
};
const STEM_SCORES = { title: 6.5, desc: 2.5, extra: 2 };
const TITLE_MIN_QUALITY = FIELD_SCORES.title[1];
// Earlier occurrences win ties; the bonus never bridges two score levels.
const POSITION_WEIGHT = 1 / 10000;

const TIER_EXACT = 0;
const TIER_PREFIX = 1;
const TIER_ALL = 2;
const TIER_SOME = 3;

const WORD_CHAR = /[\p{L}\p{N}]/u;
const WORD_RUN = /[\p{L}\p{N}]+/gu;
const NON_WORD_RUN = /[^\p{L}\p{N}]+/gu;
const ALL_WORD_CHARS = /^[\p{L}\p{N}]+$/u;
const STEM_SUFFIXES = ['ing', 'ers', 'er', 'es', 's', 'ed'];

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

function normalizeText(value, max = MAX_FIELD_LENGTH) {
  if (value === undefined || value === null) return '';
  let s = String(value);
  if (s.length > max) s = s.slice(0, max);
  return s.normalize('NFC').toLowerCase();
}

function compact(text) {
  return text.replace(NON_WORD_RUN, '');
}

function isWordChar(ch) {
  return ch !== undefined && ch !== '' && WORD_CHAR.test(ch);
}

// Best occurrence of `token` in `text`: kind 0 absent, 1 inside a word,
// 2 at a word start, 3 a whole word; `index` of that occurrence.
function findOccurrence(text, token) {
  let idx = text.indexOf(token);
  if (idx < 0) return { kind: 0, index: -1 };
  const opensWord = !isWordChar(token[0]);
  const closesWord = !isWordChar(token[token.length - 1]);
  let kind = 0;
  let index = idx;
  for (let guard = 0; idx >= 0 && guard < 64; guard++) {
    const start = opensWord || idx === 0 || !isWordChar(text[idx - 1]);
    const end = closesWord || !isWordChar(text[idx + token.length]);
    const k = start ? (end ? 3 : 2) : 1;
    if (k > kind) {
      kind = k;
      index = idx;
      if (k === 3) break;
    }
    idx = text.indexOf(token, idx + 1);
  }
  return { kind, index };
}

// Optimal string alignment distance (Levenshtein plus adjacent swaps),
// bounded: returns max + 1 as soon as the distance must exceed `max`.
function editDistance(a, b, max) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let before = null;
  let prev = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    const cur = new Array(lb + 1);
    cur[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cb = b.charCodeAt(j - 1);
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca === cb ? 0 : 1));
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) {
        v = Math.min(v, before[j - 2] + 1);
      }
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    before = prev;
    prev = cur;
  }
  return Math.min(prev[lb], max + 1);
}

function maxEdits(length) {
  if (length < MIN_FUZZY_LENGTH) return 0;
  if (length <= 6) return 1;
  if (length <= 10) return 2;
  return 3;
}

// "testing" -> "test", "hooks" -> "hook"; null when nothing sensible remains.
function stemOf(token) {
  if (token.length < 5 || !ALL_WORD_CHARS.test(token)) return null;
  for (const suffix of STEM_SUFFIXES) {
    if (token.endsWith(suffix) && token.length - suffix.length >= 3) return token.slice(0, -suffix.length);
  }
  return null;
}

// Whitespace-separated, de-duplicated query words.
function tokenize(query) {
  if (typeof query !== 'string') return [];
  const q = normalizeText(query, MAX_QUERY_LENGTH).trim();
  if (q === '') return [];
  return Array.from(new Set(q.split(/\s+/))).slice(0, MAX_QUERY_WORDS);
}

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

function buildEntry(plugin, labels) {
  const id = normalizeText(plugin.id);
  const cut = id.lastIndexOf('--');
  const leaf = cut >= 0 ? id.slice(cut + 2) : id;
  const name = normalizeText(plugin.name || plugin.id);
  const source = cut >= 0 ? id.slice(0, cut) : '';
  const extra = [getCategoryLabel(plugin, labels), plugin.category, source]
    .filter((v) => typeof v === 'string' && v !== '')
    .map((v) => normalizeText(v))
    .join(' \n ');
  const titles = leaf && leaf !== name ? [name, leaf] : [name];
  return {
    titles,
    desc: normalizeText(plugin.description),
    extra,
    compactTitles: [compact(name), compact(leaf), compact(id)].filter(Boolean),
    titleLength: name.length
  };
}

// Searchable form of `registry`, built once. Entries that are not objects
// are never returned by a search.
function buildSearchIndex(registry, categoryLabels) {
  const items = Array.isArray(registry) ? registry : [];
  const labels = toLabelMap(categoryLabels);
  const entries = items.map((p) => (p && typeof p === 'object' ? buildEntry(p, labels) : null));
  const vocabulary = new Set();
  for (const e of entries) {
    if (!e) continue;
    for (const text of [...e.titles, e.desc, e.extra]) {
      for (const w of text.match(WORD_RUN) || []) vocabulary.add(w);
    }
  }
  return { items, entries, vocabulary: Array.from(vocabulary), wordCache: new Map() };
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

// Quality of `token` in one entry (0 = no match).
function literalQuality(entry, token, compactToken) {
  if (compactToken && entry.compactTitles.includes(compactToken)) return EXACT_TITLE_QUALITY;
  let best = 0;
  for (const title of entry.titles) {
    const { kind, index } = findOccurrence(title, token);
    if (!kind) continue;
    const q = FIELD_SCORES.title[kind] + (index === 0 && kind >= 2 ? 1 : 0) - Math.min(index, 2000) * POSITION_WEIGHT;
    if (q > best) best = q;
  }
  if (best >= TITLE_MIN_QUALITY) return best;
  for (const field of ['desc', 'extra']) {
    const { kind, index } = findOccurrence(entry[field], token);
    if (!kind) continue;
    const q = FIELD_SCORES[field][kind] - Math.min(index, 2000) * POSITION_WEIGHT;
    if (q > best) best = q;
  }
  return best;
}

// Quality of a word-start occurrence of `stem` ("test" for "testing").
function stemQuality(entry, stem) {
  for (const title of entry.titles) {
    if (findOccurrence(title, stem).kind >= 2) return STEM_SCORES.title;
  }
  if (findOccurrence(entry.desc, stem).kind >= 2) return STEM_SCORES.desc;
  if (findOccurrence(entry.extra, stem).kind >= 2) return STEM_SCORES.extra;
  return 0;
}

// Nearest registry words to an unknown `token`, or null.
function corrections(index, token) {
  const k = maxEdits(token.length);
  if (!k || token.length > MAX_FUZZY_LENGTH || !ALL_WORD_CHARS.test(token)) return null;
  let best = k + 1;
  let words = [];
  for (const word of index.vocabulary) {
    if (word.length < token.length - k) continue;
    const limit = Math.min(k, best);
    let d = editDistance(token, word, limit);
    // Also compare with the word's start, for words still being typed.
    if (d > 0 && word.length > token.length) d = Math.min(d, editDistance(token, word.slice(0, token.length), limit));
    if (d < best) {
      best = d;
      words = [word];
    } else if (d === best && words.length < MAX_CORRECTIONS) {
      words.push(word);
    }
  }
  return best <= k ? { distance: best, words } : null;
}

// Per-entry quality of one query word, cached by word.
function wordScores(index, token) {
  const cached = index.wordCache.get(token);
  if (cached) {
    index.wordCache.delete(token);
    index.wordCache.set(token, cached); // keep recently used words
    return cached;
  }
  const { entries, vocabulary } = index;
  const compactToken = compact(token);
  const stem = stemOf(token);
  const scores = new Float64Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    let q = literalQuality(e, token, compactToken);
    if (stem && q < STEM_SCORES.title) q = Math.max(q, stemQuality(e, stem));
    scores[i] = q;
  }

  const known = !ALL_WORD_CHARS.test(token) ||
    vocabulary.some((w) => w.startsWith(token) || (stem !== null && w.startsWith(stem)));
  if (!known) {
    const fix = corrections(index, token);
    if (fix) {
      const penalty = FUZZY_PENALTY * fix.distance;
      const minQuality = token.length < MIN_FUZZY_DESCRIPTION_LENGTH ? TITLE_MIN_QUALITY : 0;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (!e) continue;
        let q = 0;
        for (const word of fix.words) q = Math.max(q, literalQuality(e, word, word));
        if (q > 0 && q >= minQuality) scores[i] = Math.max(scores[i], Math.max(0.25, q - penalty));
      }
    }
  }

  index.wordCache.set(token, scores);
  if (index.wordCache.size > MAX_CACHED_WORDS) index.wordCache.delete(index.wordCache.keys().next().value);
  return scores;
}

// Ranked plugins for `query`; the registry in its original order for an
// empty query.
function searchIndex(index, query) {
  const tokens = tokenize(query);
  if (tokens.length === 0) return index.items;
  const perWord = tokens.map((t) => wordScores(index, t));
  const compactQuery = compact(tokens.join(''));
  const multiWord = tokens.length > 1;

  const hits = [];
  for (let i = 0; i < index.entries.length; i++) {
    const e = index.entries[i];
    if (!e) continue;
    const phrase = multiWord && compactQuery.length >= 4 &&
      e.compactTitles.some((t) => t.includes(compactQuery));
    let all = true;
    let strong = 0;
    let score = 0;
    for (let t = 0; t < tokens.length; t++) {
      let q = perWord[t][i];
      if (phrase) q = Math.max(q, PHRASE_IN_TITLE_QUALITY);
      if (q > 0) {
        score += q;
        if (tokens[t].length >= MIN_PARTIAL_WORD_LENGTH && q >= MIN_PARTIAL_QUALITY) strong++;
      } else {
        all = false;
      }
    }
    let tier;
    if (all) {
      if (compactQuery && e.compactTitles.includes(compactQuery)) tier = TIER_EXACT;
      else if (compactQuery && e.compactTitles.some((t) => t.startsWith(compactQuery))) tier = TIER_PREFIX;
      else tier = TIER_ALL;
    } else if (multiWord && strong > 0) {
      tier = TIER_SOME;
    } else {
      continue;
    }
    hits.push({ i, tier, strong, score, titleLength: e.titleLength });
  }

  hits.sort((a, b) =>
    (a.tier - b.tier) ||
    (a.tier === TIER_SOME ? b.strong - a.strong : 0) ||
    (b.score - a.score) ||
    (a.titleLength - b.titleLength) ||
    (a.i - b.i));
  // Partial matches only top up a short list: adding words narrows results
  // until few plugins match them all.
  let end = hits.length;
  const firstPartial = hits.findIndex((h) => h.tier === TIER_SOME);
  if (firstPartial >= 0) end = Math.max(firstPartial, Math.min(hits.length, MAX_RESULTS_WITH_PARTIAL));
  return hits.slice(0, end).map((h) => index.items[h.i]);
}

// One index, many queries. `search(query)` returns the ranked plugins (all of
// them, in registry order, for an empty query).
function createSearcher(registry, { categoryLabels } = {}) {
  const index = buildSearchIndex(registry, categoryLabels || loadCategoryLabels());
  return {
    search(query) {
      return searchIndex(index, query);
    }
  };
}

module.exports = {
  loadCategoryLabels,
  toLabelMap,
  getCategoryLabel,
  buildSearchIndex,
  searchIndex,
  createSearcher,
  editDistance
};
