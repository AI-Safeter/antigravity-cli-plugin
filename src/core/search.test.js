import { describe, it, expect } from 'vitest';
const path = require('path');
const {
  createSearcher,
  buildSearchIndex,
  searchIndex,
  loadCategoryLabels,
  editDistance
} = require('./search');

const REGISTRY_PATH = path.join(__dirname, '..', '..', 'registry.json');
const REAL = require(REGISTRY_PATH).plugins;
const REAL_LABELS = loadCategoryLabels();
const real = createSearcher(REAL, { categoryLabels: REAL_LABELS });
const ids = (query, n) => real.search(query).slice(0, n).map((p) => p.id);
const text = (p) => `${p.name} ${p.id} ${p.description || ''} ${p.category} ${REAL_LABELS.get(p.category)}`.toLowerCase();
const inTitle = (p, word) => `${p.name} ${p.id.split('--').pop()}`.toLowerCase().includes(word);

const LABELS = new Map([
  ['databases', 'Databases & Storage'],
  ['frontend', 'Frontend & UI'],
  ['testing', 'Testing & Quality']
]);

const KOREAN = [
  { id: 'ko--data-analysis', name: '데이터 분석 도우미', description: '판다스로 데이터를 분석하고 시각화합니다.', category: 'data' },
  { id: 'ko--git', name: '깃 커밋 메시지', description: '커밋 메시지를 한국어로 작성합니다.', category: 'workflow' },
  { id: 'ko--test', name: '테스트 자동화', description: '단위 테스트와 통합 테스트를 작성합니다.', category: 'testing' },
  { id: 'en--pandas', name: 'pandas', description: 'Data analysis with pandas', category: 'data' },
  { id: 'ja--data', name: 'データ分析', description: 'パンダスでデータ分析', category: 'data' }
];

const FIXTURE = [
  { id: 'alpha', name: 'alpha', description: 'Schema migrations for relational databases', category: 'databases' },
  { id: 'beta', name: 'beta', description: '한국어 설명이 있는 프론트엔드 스킬', category: 'frontend' },
  { id: 'gamma', name: 'gamma 😀', description: 'Emoji friendly helper', category: 'testing' },
  { id: 'delta', name: '데이터 도우미', description: 'Data helper with a Korean name', category: 'databases' }
];

describe('createSearcher on the bundled registry', () => {
  // [query, ids expected first (in order), ids expected in the top N, N]
  const TOP = [
    ['docker', ['awesome-cursorrules--docker', 'terminalskills-skills--skills--docker-helper']],
    ['dokcer', ['awesome-cursorrules--docker', 'terminalskills-skills--skills--docker-helper']],
    ['python', ['python-pro']],
    ['pyhton', ['python-pro']],
    ['react', ['react-best-practices']],
    ['test', ['superpowers--skills--test-driven-development', 'addyosmani-agent-skills--skills--test-driven-development']],
    ['rust', ['rust-pro', 'wshobson-agents--plugins--systems-programming--skills--rust-async-patterns']],
    ['golang', ['terminalskills-skills--skills--golang']],
    ['golnag', ['terminalskills-skills--skills--golang']],
    ['django', ['terminalskills-skills--skills--django', 'django-pro']],
    ['djnago', ['terminalskills-skills--skills--django', 'django-pro']],
    ['pdf', ['claude-skills-official--skills--pdf']],
    ['kubernetes', ['terminalskills-skills--skills--kubernetes-helm', 'awesome-cursorrules--kubernetes-mkdocs-documentation-cursorrules-prompt']],
    ['kubernets', ['terminalskills-skills--skills--kubernetes-helm']],
    ['typescript', ['terminalskills-skills--skills--typescript', 'typescript-lsp']],
    ['typscript', ['terminalskills-skills--skills--typescript', 'typescript-lsp']],
    ['Docker', ['awesome-cursorrules--docker']],
    ['awesome-cursorrules--docker', ['awesome-cursorrules--docker']]
  ];

  it.each(TOP)('%s ranks the expected plugins first', (query, expected) => {
    expect(ids(query, expected.length)).toEqual(expected);
  });

  // [query, id, n]: the plugin a person typing the query is after, in the top n.
  it.each([
    ['terminal', 'bash-linux', 3],
    ['claude', 'mattpocock-skills--skills--misc--git-guardrails-claude-code', 3],
    ['claude', 'claude-skills-official--skills--claude-api', 3],
    ['react hooks', 'react-best-practices', 1],
    ['go testing', 'terminalskills-skills--skills--golang', 1],
    ['go', 'go-concurrency-patterns', 1],
    ['go', 'terminalskills-skills--skills--golang', 2],
    ['ts', 'terminalskills-skills--skills--typescript', 3],
    ['docker', 'awesome-cursorrules--docker', 1],
    ['dokcer', 'terminalskills-skills--skills--docker-helper', 2],
    ['python', 'python-pro', 1],
    ['pyhton', 'python-pro', 1],
    ['react', 'react-best-practices', 1],
    ['test', 'superpowers--skills--test-driven-development', 2],
    ['rust', 'rust-pro', 2],
    ['kubernetes', 'terminalskills-skills--skills--kubernetes-helm', 2],
    ['pdf', 'claude-skills-official--skills--pdf', 1],
    ['sql', 'postgresql', 3],
    // Two letters typed of a name: names starting with them come before
    // descriptions that use them as a word ("do", "re", "an").
    ['do', 'awesome-cursorrules--docker', 1],
    ['re', '--redis', 1],
    ['an', 'angular', 1],
    ['we', '--webpack', 1]
  ])('%s ranks %s in the top %i', (query, id, n) => {
    expect(ids(query, n).some((found) => found === id || (id.startsWith('--') && found.endsWith(id)))).toBe(true);
  });

  // [query, part of an id, n]: plugins that only match by accident stay out
  // of the top n (Infinity: out of the results).
  it.each([
    ['terminal', 'terminalskills-skills--', 1], // only the id's source part matches
    ['claude', 'claude-scientific-skills--', 3],
    ['react hooks', '--resend', 5], // "hooks" inside "webhooks"
    ['react hooks', '--clerk-auth', 5],
    ['go testing', 'django', 5], // "go" inside "Django"
    ['go', 'django', Infinity],
    ['go', 'mongodb', Infinity],
    ['go', 'algorithmic-art', Infinity],
    ['ts', 'statsmodels', Infinity], // "ts" inside "statsmodels"
    ['ts', 'secrets-management', Infinity],
    ['rust', 'trust', Infinity]
  ])('%s keeps %s out of the top %s', (query, part, n) => {
    for (const id of ids(query, n === Infinity ? undefined : n)) expect(id).not.toContain(part);
  });

  // Text of the plugin a person reads: name, id leaf, description, category.
  const readable = (p) => `${p.name} ${p.id.split('--').pop()} ${p.description || ''} ${REAL_LABELS.get(p.category) || ''}`.toLowerCase();
  const startsWord = (word) => new RegExp(`(^|[^\\p{L}\\p{N}])${word}`, 'u');

  it.each(['terminal', 'claude', 'awesome', 'te', 'ter', 'cla', 'aw', 'super'])(
    '%s ranks plugins that mention it above plugins matching only by their id source', (query) => {
      const results = real.search(query);
      expect(results.length).toBeGreaterThan(0);
      const mentions = results.map((p) => startsWord(query).test(readable(p)));
      const lastMention = mentions.lastIndexOf(true);
      const firstOther = mentions.indexOf(false);
      expect(lastMention, query).toBeLessThan(firstOther === -1 ? Infinity : firstOther);
      for (const p of results) expect(text(p), p.id).toContain(query);
    }
  );

  it.each(['go', 'ts', 'js', 'ai', 'te', 'c'])('one- and two-letter query %s matches at word starts only', (query) => {
    const results = real.search(query);
    expect(results.length).toBeGreaterThan(0);
    for (const p of results) expect(text(p), p.id).toMatch(startsWord(query));
  });

  it('keeps two-letter queries focused', () => {
    expect(real.search('ts').length).toBeLessThan(10);
    expect(real.search('go').length).toBeLessThan(15);
    // A name starting with the letters only beats whole-word names when the
    // letters are its whole first word.
    expect(ids('ai', 4)).not.toContain('terminalskills-skills--skills--airflow');
  });

  it('caps fallback matches: "terminal" is not flooded by its source namesake', () => {
    expect(real.search('terminal').length).toBeLessThanOrEqual(20);
    expect(real.search('awesome').length).toBeGreaterThan(20); // a whole source word still lists it
  });

  it.each([
    ['react hooks', 'react-best-practices', 3],
    ['python testing', 'terminalskills-skills--skills--pytest', 3],
    ['python test', 'terminalskills-skills--skills--pytest', 10],
    ['next js', 'nextjs-app-router-patterns', 5],
    ['react native', 'react-best-practices', 3]
  ])('multi-word query %s finds %s in the top %i', (query, id, n) => {
    expect(ids(query, n)).toContain(id);
  });

  it('typos find the same plugins as the correct spelling', () => {
    for (const [typo, word] of [['dokcer', 'docker'], ['pyhton', 'python'], ['djnago', 'django'], ['golnag', 'golang']]) {
      expect(ids(typo)).toEqual(ids(word));
    }
  });

  it('known words are not fuzzed: every result contains the word', () => {
    for (const word of ['react', 'test', 'rust', 'docker', 'python', 'kubernetes']) {
      const results = real.search(word);
      expect(results.length).toBeGreaterThan(0);
      for (const p of results) expect(text(p), `${word}: ${p.id}`).toContain(word);
    }
    expect(real.search('react').length).toBeLessThan(30);
    expect(real.search('rust').length).toBeLessThan(20);
  });

  it('puts plugins named after the word above those that only mention it', () => {
    for (const word of ['test', 'react', 'docker', 'python', 'typescript']) {
      const results = real.search(word);
      const firstMention = results.findIndex((p) => !inTitle(p, word));
      const lastNamed = results.map((p) => inTitle(p, word)).lastIndexOf(true);
      expect(lastNamed, word).toBeLessThan(firstMention === -1 ? Infinity : firstMention);
    }
  });

  it('returns nothing for gibberish', () => {
    expect(real.search('zzqqxx')).toEqual([]);
    expect(real.search('qwxzv kjqqz')).toEqual([]);
  });

  it('keeps per-keystroke cost low', () => {
    const fresh = createSearcher(REAL, { categoryLabels: loadCategoryLabels() });
    const queries = ['kubernetes', 'dokcer', 'react hooks', 'pyhton testng', 'typescript react nextjs', 'terminal',
      'go testing', '데이터분석', '커밋 메세지',
      'Use when implementing any feature or bugfix, before writing implementation code'];
    let keystrokes = 0;
    let worst = 0;
    const started = process.hrtime.bigint();
    for (const q of queries) {
      for (let i = 1; i <= q.length; i++) {
        const t = process.hrtime.bigint();
        fresh.search(q.slice(0, i));
        worst = Math.max(worst, Number(process.hrtime.bigint() - t) / 1e6);
        keystrokes++;
      }
    }
    const average = Number(process.hrtime.bigint() - started) / 1e6 / keystrokes;
    expect(average).toBeLessThan(5);
    expect(worst).toBeLessThan(100); // generous: shared CI machines stall
  });
});

describe('createSearcher on fixtures', () => {
  const fixture = createSearcher(FIXTURE, { categoryLabels: LABELS });

  it('returns the registry unchanged for an empty query', () => {
    expect(fixture.search('')).toBe(FIXTURE);
    expect(fixture.search('   ')).toBe(FIXTURE);
    expect(fixture.search(undefined)).toBe(FIXTURE);
  });

  it('ranks an exact name match first', () => {
    const registry = [
      { id: 'react-native-pro', name: 'react-native-pro', description: 'react react react native expert' },
      { id: 'reactive-streams', name: 'reactive-streams', description: 'react to events' },
      { id: 'react', name: 'react', description: 'Components' }
    ];
    expect(createSearcher(registry, { categoryLabels: LABELS }).search('react')[0].id).toBe('react');
  });

  it('weights name above description', () => {
    const registry = [
      { id: 'one', name: 'helper', description: 'Mentions kubernetes deep inside a long description about many other things' },
      { id: 'two', name: 'kubernetes-ops', description: 'Cluster operations' }
    ];
    expect(createSearcher(registry, { categoryLabels: LABELS }).search('kubernetes').map((p) => p.id)).toEqual(['two', 'one']);
  });

  it('matches words late in long descriptions', () => {
    const registry = [{ id: 'x', name: 'x', description: `${'filler words '.repeat(30)}observability` }];
    expect(createSearcher(registry, { categoryLabels: LABELS }).search('observability')).toHaveLength(1);
  });

  it('matches Korean queries against Korean descriptions and names', () => {
    expect(fixture.search('프론트엔드').map((p) => p.id)).toEqual(['beta']);
    expect(fixture.search('프론트').map((p) => p.id)).toEqual(['beta']);
    expect(fixture.search('데이터')[0].id).toBe('delta');
    expect(fixture.search('데이터 도우미')[0].id).toBe('delta');
  });

  it('matches Korean written without spaces, inside compounds and with typos', () => {
    const korean = createSearcher(KOREAN, { categoryLabels: new Map([['data', '데이터']]) });
    const top = (query) => korean.search(query).map((p) => p.id);
    expect(top('데이터분석')[0]).toBe('ko--data-analysis'); // "데이터 분석 도우미"
    expect(top('데이터 분석')[0]).toBe('ko--data-analysis');
    expect(top('분석도우미')).toEqual(['ko--data-analysis']);
    expect(top('커밋 메시지')[0]).toBe('ko--git');
    expect(top('커밋 메세지')[0]).toBe('ko--git'); // common misspelling of 메시지
    expect(top('메세지')).toEqual(['ko--git']);
    // A two-syllable word is enough for a partial match.
    expect(top('커밋 zzzzzz')).toEqual(['ko--git']);
    expect(top('자동화 qqqqqq')).toEqual(['ko--test']);
    // CJK compounds: any position starts a word.
    expect(top('分析')).toEqual(['ja--data']);
    expect(top('자동')).toEqual(['ko--test']);
  });

  it('counts a match inside a word only for one-word queries in names', () => {
    const registry = [
      { id: 'webhooks', name: 'webhooks', description: 'Receive webhooks from services' },
      { id: 'react-ui', name: 'react-ui', description: 'React components' },
      { id: 'mysql', name: 'mysql', description: 'Relational database' },
      { id: 'reports', name: 'reports', description: 'Runs SQL reports you can trust' }
    ];
    const s = createSearcher(registry, { categoryLabels: LABELS });
    expect(s.search('react hooks').map((p) => p.id)).toEqual(['react-ui']);
    expect(s.search('hooks').map((p) => p.id)).toEqual(['webhooks']);
    expect(s.search('sql').map((p) => p.id)).toEqual(['mysql', 'reports']);
    expect(s.search('rust')).toEqual([]); // inside "trust" in a description
  });

  it('matches one- and two-letter words at word starts, whole words first', () => {
    const registry = [
      { id: 'django', name: 'django', description: 'Web framework' },
      { id: 'google', name: 'google-apis', description: 'Google services' },
      { id: 'services', name: 'services', description: 'Small services in Go' },
      { id: 'golang', name: 'golang', description: 'Tooling for the language' },
      { id: 'go-kit', name: 'go-kit', description: 'Microservices toolkit' },
      { id: 'cloud-gopher', name: 'cloud-gopher', description: 'Deploys things' }
    ];
    const s = createSearcher(registry, { categoryLabels: LABELS });
    // A whole name word, then names starting with the letters (being typed),
    // then the whole word in a description, then a later name word start.
    expect(s.search('go').map((p) => p.id)).toEqual(['go-kit', 'golang', 'google', 'services', 'cloud-gopher']);
    expect(s.search('ng')).toEqual([]);
  });

  it('ranks the id source below real matches and extends ids only past it', () => {
    const registry = [
      { id: 'terminalskills--nx', name: 'nx', description: 'Monorepo builds' },
      { id: 'terminalskills--zod', name: 'zod', description: 'Schemas' },
      { id: 'bash', name: 'bash', description: 'Terminal patterns' }
    ];
    const s = createSearcher(registry, { categoryLabels: LABELS });
    expect(s.search('terminal').map((p) => p.id)).toEqual(['bash', 'terminalskills--nx', 'terminalskills--zod']);
    expect(s.search('terminalskills--n').map((p) => p.id)).toEqual(['terminalskills--nx']);
    expect(s.search('terminalskills--zod').map((p) => p.id)).toEqual(['terminalskills--zod']);
  });

  it('matches the category label as a weak signal', () => {
    expect(fixture.search('Storage').map((p) => p.id)).toEqual(['alpha', 'delta']);
  });

  it('tolerates typos in long words', () => {
    expect(fixture.search('migratoins').map((p) => p.id)).toEqual(['alpha']);
    expect(fixture.search('relatoinal').map((p) => p.id)).toEqual(['alpha']);
  });

  it('matches stems ("testing" finds "tests")', () => {
    const registry = [{ id: 'runner', name: 'runner', description: 'Runs unit tests' }];
    expect(createSearcher(registry, { categoryLabels: LABELS }).search('testing')).toHaveLength(1);
  });

  it('ranks plugins matching every word above those matching only some', () => {
    // alpha has both words; delta only "databases" (its category label).
    expect(fixture.search('schema databases').map((p) => p.id)).toEqual(['alpha', 'delta']);
    // Nothing matches both: plugins matching either word, best first.
    expect(fixture.search('schema emoji').map((p) => p.id)).toEqual(['alpha', 'gamma']);
  });

  it('adds partial matches only to top up a short list', () => {
    const registry = Array.from({ length: 30 }, (_, i) => ({ id: `p${i}`, name: `p${i}`, description: i < 25 ? 'alpha beta' : 'alpha' }));
    const s = createSearcher(registry, { categoryLabels: LABELS });
    expect(s.search('alpha beta')).toHaveLength(25);
    expect(s.search('alpha gamma')).toHaveLength(20); // no full match: the best 20 partial ones
  });

  it('returns nothing for unrelated queries', () => {
    expect(fixture.search('zzqqxx')).toEqual([]);
  });

  it('skips entries that are not objects and survives odd fields', () => {
    const registry = [null, 'x', { id: 'ok', name: 'ok', description: 42 }, { id: 'n' }];
    const s = createSearcher(registry, { categoryLabels: LABELS });
    expect(s.search('ok').map((p) => p.id)).toEqual(['ok']);
    expect(s.search('n').map((p) => p.id)).toEqual(['n']);
    expect(s.search('')).toBe(registry);
  });

  it('bounds huge fields and queries', () => {
    const registry = [{ id: 'big', name: 'big', description: 'needle '.repeat(100000) }];
    const index = buildSearchIndex(registry, LABELS);
    const t = Date.now();
    expect(searchIndex(index, 'needle')).toHaveLength(1);
    expect(searchIndex(index, 'needle '.repeat(10000))).toHaveLength(1);
    expect(Date.now() - t).toBeLessThan(500);
  });
});

describe('editDistance', () => {
  it('counts an adjacent swap as one edit', () => {
    expect(editDistance('dokcer', 'docker', 2)).toBe(1);
    expect(editDistance('pyhton', 'python', 2)).toBe(1);
    expect(editDistance('golnag', 'golang', 2)).toBe(1);
  });

  it('counts insertions, deletions and substitutions', () => {
    expect(editDistance('kitten', 'sitting', 5)).toBe(3);
    expect(editDistance('', 'abc', 5)).toBe(3);
    expect(editDistance('same', 'same', 0)).toBe(0);
  });

  it('stops at the bound', () => {
    expect(editDistance('abcdef', 'uvwxyz', 2)).toBe(3);
    expect(editDistance('a', 'abcdefgh', 2)).toBe(3);
  });
});
