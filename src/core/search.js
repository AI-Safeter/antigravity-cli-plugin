// Plugin search ranking shared by the interactive search screen and the
// `ag-plugin search` command, so both return the same results in the same order.
//
// Results come in tiers, best first:
//   0. exact   the query is the plugin's name, id or id leaf (the part after
//              the last "--"), ignoring case, spaces and punctuation
//   1. prefix  the name or id leaf starts with the query. The full id counts
//              only when the query runs past its source part, so "terminal"
//              does not pull in every "terminalskills-skills--..." plugin.
//   2. all     every query word matches strongly somewhere in name, leaf,
//              description, category or id: at a word start, by its stem, as a
//              corrected typo, or as part of the query written as one phrase
//              in the name ("reacthooks", "데이터분석"). A one-word query that
//              is a registry word also matches at the end of a name word
//              ("sql" in "postgresql", "test" in "pytest").
//   3. some    a fallback that only tops the list up to MAX_RESULTS_WITH_PARTIAL:
//              multi-word queries matching some words strongly (most words
//              first), and plugins that match only weakly: inside a name word
//              ("ter" in "patterns") or at the start of a word of the id's
//              source part ("terminal" in "terminalskills-skills--...")
// A match inside a word never counts as matching a query word next to other
// words ("hooks" in "webhooks" for "react hooks"); inside a description word
// it never counts at all ("rust" in "trust"). Either only adds to the score.
// Words of one or two letters ("go", "ts") match at word starts only, whole
// words first; a name that starts with them comes right after names that
// contain them as a whole word ("do" -> "docker" before descriptions saying
// "do"). In CJK text any position starts a word.
//
// Inside a tier, plugins are ordered by match quality (FIELD_SCORES): name or
// leaf beats description, which beats category, which beats the id; a whole
// word beats a word prefix beats a match inside a word; earlier beats later.
//
// Typos are corrected only for query words that occur nowhere in the registry
// at a word start ("dokcer", "pyhton", "메세지"): such a word is replaced by the
// nearest registry words by edit distance (adjacent swaps count as one edit).
// Words that do occur are never fuzzed, so "test" does not pull in "best", and
// "react" does not pull in "reach".
//
// The index is built once per registry; per-word matches are cached, so a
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
// Words of at most this many letters match at word starts only, and outside
// name and leaf only whole words count as a match.
const MAX_SHORT_WORD_LENGTH = 2;
// A word prefix of a short word ("go" in "google") scores this fraction of a
// normal prefix, so whole words ("Go") come first.
const SHORT_PREFIX_FACTOR = 0.5;
// Query words this long (in characters; CJK: MIN_CJK_WORD_LENGTH) can carry a
// partial match on their own.
const MIN_PARTIAL_WORD_LENGTH = 3;
const MIN_CJK_WORD_LENGTH = 2;
const MIN_PARTIAL_QUALITY = 2.5; // a word-start match in the category or better
const MAX_RESULTS_WITH_PARTIAL = 20;
const MIN_PHRASE_LENGTH = 4; // characters of the query without spaces (CJK: 2)
const PHRASE_IN_TITLE_QUALITY = 7;
const EXACT_TITLE_QUALITY = 12;

// How much a match tells about a plugin. TRACE only adds to the score; WEAK
// lets a plugin into the fallback tier; STRONG counts toward "all words".
// INNER, the end of a name word ("sql" in "postgresql", "test" in "pytest",
// "script" in "typescript"), is strong for a one-word query and weak next to
// other words ("hooks" in "webhooks" is no match for "react hooks").
const TRACE = 0;
const WEAK = 1;
const INNER = 2;
const STRONG = 3;

// Kinds of occurrence (findOccurrence).
const ABSENT = 0;
const INSIDE = 1; // "ter" in "patterns"
const WORD_END = 2; // "sql" in "mysql"
const WORD_START = 3; // "react" in "reactive"
const WHOLE_WORD = 4;

// Quality and level of an occurrence by field and kind ([inside a word, end
// of a word, word start, whole word]). Title = name and id leaf; id = the
// whole id, i.e. its source part. A title word start at the very start of
// the field earns START_BONUS.
const FIELD_SCORES = {
  title: [4, 4.5, 7, 9],
  desc: [1, 1, 3, 4],
  category: [0.5, 0.5, 2.5, 3],
  id: [0.25, 0.25, 1.5, 2]
};
const FIELD_LEVELS = {
  title: [WEAK, INNER, STRONG, STRONG],
  desc: [TRACE, TRACE, STRONG, STRONG],
  category: [TRACE, TRACE, STRONG, STRONG],
  id: [TRACE, TRACE, WEAK, STRONG]
};
const START_BONUS = 1;
// Short words: a name or leaf that starts with the word ("do" -> "docker",
// "re" -> "redis": the name being typed) ranks above the word as a whole
// word in a description (4), but below the word as a whole name word (9).
// Word starts later in the name ("co" in "doc-coauthoring") get no bonus.
const SHORT_START_BONUS = 1;
const OTHER_FIELDS = ['desc', 'category', 'id'];
const MAX_OTHER_FIELD_SCORE = Math.max(...OTHER_FIELDS.map((f) => FIELD_SCORES[f][WHOLE_WORD - 1]));
const STEM_SCORES = { title: 6.5, desc: 2.5, category: 2, id: 1.25 };
const STEM_LEVELS = { title: STRONG, desc: STRONG, category: STRONG, id: WEAK };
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
// Scripts written without spaces between words (Hangul compounds too:
// "데이터분석"): any position in them starts a word.
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const ASCII = /^[\x00-\x7F]*$/;
const STEM_SUFFIXES = ['ing', 'ers', 'er', 'es', 's', 'ed'];
// "coding" -> "cod" finds "code"; other suffixes need a longer stem, so that
// "super" does not become "sup".
const MIN_STEM_LENGTH = { ing: 3 };
const DEFAULT_MIN_STEM_LENGTH = 4;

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

function isCJK(ch) {
  return ch !== undefined && ch !== '' && CJK_CHAR.test(ch);
}

function hasCJK(text) {
  return !ASCII.test(text) && CJK_CHAR.test(text);
}

// Marks, joiners and variation selectors extend the character before them.
const CLUSTER_EXTEND = /[\p{M}\u200D\uFE0E\uFE0F]/u;

// Number of user-perceived characters in `text` ("é" or "한" is one), counted
// as the code points that start a grapheme cluster: exact for words, and
// cheaper than Intl.Segmenter, which loads ICU data on first use.
function graphemeLength(text) {
  if (ASCII.test(text)) return text.length;
  let n = 0;
  for (const ch of text) if (!CLUSTER_EXTEND.test(ch)) n++;
  return n;
}

// Best occurrence of `token` in `text` as { kind, index }: kind ABSENT,
// INSIDE a word, at a WORD_END, at a WORD_START or a WHOLE_WORD. With
// `startsOnly`, occurrences inside a word do not count.
function findOccurrence(text, token, startsOnly = false) {
  let idx = text.indexOf(token);
  if (idx < 0) return { kind: ABSENT, index: -1 };
  const first = String.fromCodePoint(token.codePointAt(0));
  const last = token[token.length - 1];
  const opensWord = !isWordChar(first) || isCJK(first);
  const closesWord = !isWordChar(last);
  const lastIsCJK = isCJK(last);
  let kind = ABSENT;
  let index = -1;
  for (let guard = 0; idx >= 0 && guard < 64; guard++) {
    const before = text[idx - 1];
    const after = text[idx + token.length];
    const start = opensWord || idx === 0 || !isWordChar(before) || isCJK(before);
    const end = closesWord || !isWordChar(after) || (!lastIsCJK && isCJK(after));
    let k;
    if (start) k = end ? WHOLE_WORD : WORD_START;
    else if (startsOnly) k = ABSENT;
    else k = end ? WORD_END : INSIDE;
    if (k > kind) {
      kind = k;
      index = idx;
      if (k === WHOLE_WORD) break;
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

// Length for typo tolerance: a CJK character carries about as much as two
// Latin letters ("메세지" may have one typo, like a six-letter word).
function fuzzyLength(token) {
  let n = 0;
  for (const ch of token) n += isCJK(ch) ? 2 : 1;
  return n;
}

// "testing" -> "test", "hooks" -> "hook"; null when nothing sensible remains.
function stemOf(token) {
  if (token.length < 5 || !ALL_WORD_CHARS.test(token)) return null;
  for (const suffix of STEM_SUFFIXES) {
    if (!token.endsWith(suffix)) continue;
    const stem = token.slice(0, -suffix.length);
    if (stem.length >= (MIN_STEM_LENGTH[suffix] || DEFAULT_MIN_STEM_LENGTH)) return stem;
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

// `text` without spaces and punctuation, with the offsets (in the compact
// form) where its words start: "react-hooks" -> "reacthooks", {0, 5}.
function compactForm(text) {
  const starts = new Set();
  let value = '';
  for (const m of text.matchAll(WORD_RUN)) {
    starts.add(value.length);
    value += m[0];
  }
  return { value, starts };
}

function buildEntry(plugin, labels) {
  const id = normalizeText(plugin.id);
  const cut = id.lastIndexOf('--');
  const leaf = cut >= 0 ? id.slice(cut + 2) : id;
  const name = normalizeText(plugin.name || plugin.id);
  const category = [getCategoryLabel(plugin, labels), plugin.category]
    .filter((v) => typeof v === 'string' && v !== '')
    .map((v) => normalizeText(v))
    .join(' \n ');
  const titles = leaf && leaf !== name ? [name, leaf] : [name];
  const forms = titles.map(compactForm).filter((f) => f.value !== '');
  const compactId = compact(id);
  return {
    titles,
    desc: normalizeText(plugin.description),
    category,
    // Only ids with a source part add anything beyond the leaf.
    id: cut >= 0 ? id : '',
    forms,
    compactTitles: [...forms.map((f) => f.value), compactId].filter(Boolean),
    compactId,
    compactSourceLength: cut >= 0 ? compact(id.slice(0, cut)).length : 0,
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
    for (const text of [...e.titles, e.desc, e.category, e.id]) {
      for (const w of text.match(WORD_RUN) || []) vocabulary.add(w);
    }
  }
  return { items, entries, vocabulary: Array.from(vocabulary), words: vocabulary, wordCache: new Map() };
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

// Best match of `token` in one entry as { score, level } (score 0 = none).
// Options: `short` words match at word starts only; their word prefixes
// score less and, outside name and leaf, are weak. `word`: the token is a
// whole word somewhere in the registry, so the end of a name word counts
// ("sql" in "mysql"); a fragment being typed ("ter" in "character") does not.
// `titlesOnly`: only name and leaf are searched.
function literalMatch(entry, token, compactToken, { short = false, word = true, titlesOnly = false } = {}) {
  if (compactToken && entry.compactTitles.includes(compactToken)) return { score: EXACT_TITLE_QUALITY, level: STRONG };
  let score = 0;
  let level = TRACE;
  const consider = (field, kind, index) => {
    const shortStart = short && kind === WORD_START;
    let q = FIELD_SCORES[field][kind - 1] * (shortStart ? SHORT_PREFIX_FACTOR : 1) -
      Math.min(index, MAX_FIELD_LENGTH) * POSITION_WEIGHT;
    if (field === 'title' && index === 0 && kind >= WORD_START) q += shortStart ? SHORT_START_BONUS : START_BONUS;
    if (q > score) score = q;
    let l = FIELD_LEVELS[field][kind - 1];
    // "go" at the start of "google" in a description is a weak hint.
    if (shortStart && field !== 'title') l = Math.min(WEAK, l);
    if (kind === WORD_END && !word) l = Math.min(WEAK, l);
    if (l > level) level = l;
  };
  for (const title of entry.titles) {
    const { kind, index } = findOccurrence(title, token, short);
    if (kind) consider('title', kind, index);
  }
  // Other fields score below a strong title match (except a short word's
  // prefix); they still matter when the title only has the word inside one.
  if ((level === STRONG && score >= MAX_OTHER_FIELD_SCORE) || titlesOnly) return { score, level };
  for (const field of OTHER_FIELDS) {
    if (!entry[field]) continue;
    const { kind, index } = findOccurrence(entry[field], token, short);
    if (kind) consider(field, kind, index);
  }
  return { score, level };
}

// Best word-start occurrence of `stem` ("test" for "testing").
function stemMatch(entry, stem) {
  for (const title of entry.titles) {
    if (findOccurrence(title, stem, true).kind) return { score: STEM_SCORES.title, level: STEM_LEVELS.title };
  }
  for (const field of OTHER_FIELDS) {
    if (entry[field] && findOccurrence(entry[field], stem, true).kind) {
      return { score: STEM_SCORES[field], level: STEM_LEVELS[field] };
    }
  }
  return null;
}

// Nearest registry words to an unknown `token`, or null.
function corrections(index, token) {
  const k = maxEdits(fuzzyLength(token));
  if (!k || token.length > MAX_FUZZY_LENGTH || !ALL_WORD_CHARS.test(token)) return null;
  if (hasCJK(token) && graphemeLength(token) < 3) return null; // two syllables: too many neighbours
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

// Per-entry match of one query word, cached by word: scores (0 = no match)
// and levels (TRACE / WEAK / INNER / STRONG).
function wordMatches(index, token) {
  const cached = index.wordCache.get(token);
  if (cached) {
    index.wordCache.delete(token);
    index.wordCache.set(token, cached); // keep recently used words
    return cached;
  }
  const { entries, vocabulary } = index;
  const compactToken = compact(token);
  const cjk = hasCJK(token);
  const length = graphemeLength(token);
  const short = !cjk && length <= MAX_SHORT_WORD_LENGTH;
  const stem = stemOf(token);
  const word = index.words.has(token);
  const scores = new Float64Array(entries.length);
  const levels = new Uint8Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    let m = literalMatch(e, token, compactToken, { short, word });
    if (stem && m.score < STEM_SCORES.title) {
      const s = stemMatch(e, stem);
      if (s) m = { score: Math.max(m.score, s.score), level: Math.max(m.level, s.level) };
    }
    scores[i] = m.score;
    levels[i] = m.level;
  }

  const known = !ALL_WORD_CHARS.test(token) || vocabulary.some((w) =>
    w.startsWith(token) || (cjk && w.includes(token)) || (stem !== null && w.startsWith(stem)));
  if (!known) {
    const fix = corrections(index, token);
    if (fix) {
      const penalty = FUZZY_PENALTY * fix.distance;
      const titlesOnly = fuzzyLength(token) < MIN_FUZZY_DESCRIPTION_LENGTH;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (!e) continue;
        let best = null;
        for (const fixed of fix.words) {
          const m = literalMatch(e, fixed, fixed, { titlesOnly });
          if (m.score > 0 && (!best || m.score > best.score)) best = m;
        }
        if (!best || (titlesOnly && best.level < WEAK)) continue;
        const q = Math.max(0.25, best.score - penalty);
        if (q > scores[i]) scores[i] = q;
        if (best.level > levels[i]) levels[i] = best.level;
      }
    }
  }

  const result = {
    scores,
    levels,
    short,
    // Whether a strong match of this word alone earns a partial result.
    partial: length >= (cjk ? MIN_CJK_WORD_LENGTH : MIN_PARTIAL_WORD_LENGTH)
  };
  index.wordCache.set(token, result);
  if (index.wordCache.size > MAX_CACHED_WORDS) index.wordCache.delete(index.wordCache.keys().next().value);
  return result;
}

// Whether `query` (compact) occurs in the compact title `form` starting at
// one of its words; in CJK text, anywhere.
function phraseIn(form, query, anywhere) {
  let idx = form.value.indexOf(query);
  for (let guard = 0; idx >= 0 && guard < 64; guard++) {
    if (anywhere || form.starts.has(idx)) return true;
    idx = form.value.indexOf(query, idx + 1);
  }
  return false;
}

// Ranked plugins for `query`; the registry in its original order for an
// empty query.
function searchIndex(index, query) {
  const tokens = tokenize(query);
  if (tokens.length === 0) return index.items;
  const words = tokens.map((t) => wordMatches(index, t));
  const compactQuery = compact(tokens.join(''));
  const cjkQuery = hasCJK(compactQuery);
  // The query written as one phrase, with or without spaces: "react hooks"
  // and "reacthooks" both find "react-hooks-helper", "데이터분석" finds
  // "데이터 분석 도우미".
  const phraseLength = compactQuery === '' ? 0 : graphemeLength(compactQuery);
  const tryPhrase = phraseLength >= (cjkQuery ? MIN_CJK_WORD_LENGTH : MIN_PHRASE_LENGTH);
  const anywhere = cjkQuery && isCJK(String.fromCodePoint(compactQuery.codePointAt(0)));
  const multiWord = tokens.length > 1;
  const strongLevel = multiWord ? STRONG : INNER;
  // A one- or two-letter query is a name prefix only as a whole first word:
  // "ai" -> "ai-security", not "airflow".
  const wholeFirstWord = !multiWord && words[0].short;
  const startsTitle = (f) => f.value.startsWith(compactQuery) &&
    (!wholeFirstWord || f.value.length === compactQuery.length || f.starts.has(compactQuery.length));
  // The id counts only once the query runs past its source part.
  const startsEntry = (e) => e.forms.some(startsTitle) ||
    (e.compactSourceLength > 0 && compactQuery.length > e.compactSourceLength && e.compactId.startsWith(compactQuery));

  const hits = [];
  for (let i = 0; i < index.entries.length; i++) {
    const e = index.entries[i];
    if (!e) continue;
    const phrase = tryPhrase && e.forms.some((f) => phraseIn(f, compactQuery, anywhere));
    let matched = true;
    let weak = true;
    let strongAll = true;
    let strong = 0;
    let score = 0;
    for (let t = 0; t < tokens.length; t++) {
      let q = words[t].scores[i];
      let level = words[t].levels[i];
      if (phrase) {
        q = Math.max(q, PHRASE_IN_TITLE_QUALITY);
        level = STRONG;
      }
      if (q > 0) score += q;
      else matched = false;
      if (q <= 0 || level < strongLevel) strongAll = false;
      if (q <= 0 || level < WEAK) weak = false;
      if (q >= MIN_PARTIAL_QUALITY && level >= strongLevel && words[t].partial) strong++;
    }
    let tier;
    if (matched && compactQuery && e.compactTitles.includes(compactQuery)) tier = TIER_EXACT;
    else if (matched && compactQuery && startsEntry(e)) tier = TIER_PREFIX;
    else if (strongAll) tier = TIER_ALL;
    else if (weak || (multiWord && strong > 0)) tier = TIER_SOME;
    else continue;
    hits.push({ i, tier, strong, score, titleLength: e.titleLength });
  }

  hits.sort((a, b) =>
    (a.tier - b.tier) ||
    (a.tier === TIER_SOME ? b.strong - a.strong : 0) ||
    (b.score - a.score) ||
    (a.titleLength - b.titleLength) ||
    (a.i - b.i));
  // Partial and weak matches only top up a short list: adding words narrows
  // results until few plugins match them all.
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
