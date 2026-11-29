// arXiv API client: query building, Atom XML parsing, caching and rate limiting.
// arXiv asks clients to wait ~3 seconds between requests, so every outgoing
// request goes through a single throttled queue, and repeated queries are
// answered from an in-memory cache.

const { XMLParser } = require('fast-xml-parser');

const ARXIV_ENDPOINT = 'https://export.arxiv.org/api/query';

const CATEGORIES = [
  { id: 'cs.AI', name: 'Artificial Intelligence' },
  { id: 'cs.LG', name: 'Machine Learning' },
  { id: 'cs.CL', name: 'Computation and Language (NLP)' },
  { id: 'cs.CV', name: 'Computer Vision' },
  { id: 'cs.CR', name: 'Cryptography and Security' },
  { id: 'cs.DS', name: 'Data Structures and Algorithms' },
  { id: 'cs.DB', name: 'Databases' },
  { id: 'cs.DC', name: 'Distributed Computing' },
  { id: 'cs.HC', name: 'Human-Computer Interaction' },
  { id: 'cs.IR', name: 'Information Retrieval' },
  { id: 'cs.RO', name: 'Robotics' },
  { id: 'cs.SE', name: 'Software Engineering' },
  { id: 'stat.ML', name: 'Statistics: Machine Learning' },
  { id: 'math.OC', name: 'Optimization and Control' },
  { id: 'eess.SP', name: 'Signal Processing' },
  { id: 'q-bio.NC', name: 'Neurons and Cognition' },
  { id: 'q-fin.CP', name: 'Computational Finance' },
  { id: 'econ.EM', name: 'Econometrics' },
  { id: 'quant-ph', name: 'Quantum Physics' },
  { id: 'astro-ph.CO', name: 'Cosmology' },
  { id: 'cond-mat.str-el', name: 'Strongly Correlated Electrons' },
  { id: 'hep-th', name: 'High Energy Physics: Theory' },
];
const CATEGORY_IDS = new Set(CATEGORIES.map((c) => c.id));

const SORTS = {
  relevance: { sortBy: 'relevance', sortOrder: 'descending' },
  newest: { sortBy: 'submittedDate', sortOrder: 'descending' },
  oldest: { sortBy: 'submittedDate', sortOrder: 'ascending' },
  updated: { sortBy: 'lastUpdatedDate', sortOrder: 'descending' },
};

// ---------- query building ----------

// Keep letters, digits, hyphens, dots and apostrophes; everything else
// (quotes, parentheses, colons) would break arXiv's query syntax.
function tokenize(text) {
  if (!text) return [];
  return String(text)
    .normalize('NFKC')
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}\-.']/gu, ''))
    .filter((t) => t.length > 0)
    .slice(0, 12);
}

// "2024-01-31" -> "202401310000" (arXiv's YYYYMMDDHHMM), rejecting impossible dates.
function toArxivDate(value, time) {
  if (!value) return null;
  const date = new Date(value);
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(date.getTime()) &&
    date.toISOString().startsWith(value);
  if (!valid) throw new ValidationError(`Invalid date: ${value}`);
  return value.replaceAll('-', '') + time;
}

function buildSearchQuery({ q, title, author, category, from, to } = {}) {
  const parts = [];
  for (const t of tokenize(q)) parts.push(`all:${t}`);
  for (const t of tokenize(title)) parts.push(`ti:${t}`);
  for (const t of tokenize(author)) parts.push(`au:${t}`);
  if (category) {
    if (!CATEGORY_IDS.has(category)) {
      throw new ValidationError(`Unknown category: ${category}`);
    }
    parts.push(`cat:${category}`);
  }
  if (parts.length === 0) {
    throw new ValidationError('Enter a keyword, title, author or category.');
  }
  const start = toArxivDate(from, '0000');
  const end = toArxivDate(to, '2359');
  if (start && end && start > end) throw new ValidationError('"From" date must be before "To" date.');
  if (start || end) parts.push(`submittedDate:[${start ?? '199101010000'} TO ${end ?? '209912312359'}]`);
  return parts.join(' AND ');
}

function clampInt(value, { min, max, fallback }) {
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function buildSearchParams(input = {}) {
  const sortKey = input.sort && SORTS[input.sort] ? input.sort : 'relevance';
  const params = new URLSearchParams({
    search_query: buildSearchQuery(input),
    start: String(clampInt(input.start, { min: 0, max: 10000, fallback: 0 })),
    max_results: String(clampInt(input.limit, { min: 1, max: 50, fallback: 10 })),
    sortBy: SORTS[sortKey].sortBy,
    sortOrder: SORTS[sortKey].sortOrder,
  });
  return params;
}

// arXiv ids look like 2401.01234, 2401.01234v2, or old-style hep-th/9901001v1.
const ARXIV_ID_RE = /^(\d{4}\.\d{4,5}|[a-z-]+(\.[A-Z]{2})?\/\d{7})(v\d+)?$/;

function isValidArxivId(id) {
  return typeof id === 'string' && ARXIV_ID_RE.test(id);
}

// ---------- parsing ----------

const parser = new XMLParser({
  ignoreAttributes: false,
  // keep every value as a string; otherwise ids like "2401.01230" become numbers
  parseTagValue: false,
  parseAttributeValue: false,
  attributeNamePrefix: '',
  removeNSPrefix: true,
  isArray: (name) => ['entry', 'author', 'link', 'category'].includes(name),
});

const asText = (v) => (typeof v === 'string' ? v : v?.['#text'] ?? '');
const squash = (s) => asText(s).replace(/\s+/g, ' ').trim();

function parseEntry(entry) {
  const absUrl = asText(entry.id);
  const fullId = absUrl.replace(/^https?:\/\/arxiv\.org\/abs\//, '');
  const links = entry.link || [];
  const pdf = links.find((l) => l.title === 'pdf' || l.type === 'application/pdf');
  const versionMatch = fullId.match(/v(\d+)$/);
  return {
    id: fullId.replace(/v\d+$/, ''),
    version: versionMatch ? Number(versionMatch[1]) : 1,
    title: squash(entry.title),
    summary: squash(entry.summary),
    authors: (entry.author || []).map((a) => squash(a.name)),
    published: asText(entry.published),
    updated: asText(entry.updated),
    primaryCategory: entry.primary_category?.term || null,
    categories: (entry.category || []).map((c) => c.term),
    comment: entry.comment ? squash(entry.comment) : null,
    journalRef: entry.journal_ref ? squash(entry.journal_ref) : null,
    doi: entry.doi ? squash(entry.doi) : null,
    absUrl: absUrl.replace(/^http:/, 'https:'),
    pdfUrl: pdf ? pdf.href.replace(/^http:/, 'https:') : null,
  };
}

function parseFeed(xml) {
  const doc = parser.parse(xml);
  const feed = doc.feed;
  if (!feed) throw new Error('Unexpected response from arXiv');
  const entries = (feed.entry || [])
    // arXiv returns a single "Error" entry for malformed queries.
    .filter((e) => !(asText(e.title) === 'Error' && !e.author))
    .map(parseEntry);
  return {
    total: Number(asText(feed.totalResults)) || 0,
    start: Number(asText(feed.startIndex)) || 0,
    perPage: Number(asText(feed.itemsPerPage)) || entries.length,
    papers: entries,
  };
}

// ---------- caching and throttling ----------

class TTLCache {
  constructor({ ttlMs = 10 * 60 * 1000, max = 200 } = {}) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.map = new Map();
  }
  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (Date.now() > hit.expires) {
      this.map.delete(key);
      return undefined;
    }
    // refresh LRU position
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }
  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, expires: Date.now() + this.ttlMs });
    while (this.map.size > this.max) {
      this.map.delete(this.map.keys().next().value);
    }
  }
  delete(key) {
    this.map.delete(key);
  }
}

function createThrottle(minIntervalMs) {
  let last = 0;
  let chain = Promise.resolve();
  return function throttle(task) {
    const run = chain.then(async () => {
      const wait = last + minIntervalMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      return task();
    });
    // keep the queue alive even if a task fails
    chain = run.catch(() => {});
    return run;
  };
}

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

function createArxivClient({
  fetchImpl = globalThis.fetch,
  minIntervalMs = 3000,
  cache = new TTLCache(),
  timeoutMs = 15000,
} = {}) {
  const throttle = createThrottle(minIntervalMs);

  // The cache holds promises, so identical concurrent requests share one upstream call.
  async function request(params) {
    const url = `${ARXIV_ENDPOINT}?${params.toString()}`;
    const hit = cache.get(url);
    if (hit) return { ...(await hit), cached: true };

    const pending = throttle(async () => {
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': 'ScholarlyInsight/1.0 (student project)' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const err = new Error(`arXiv responded with ${res.status}`);
        err.status = 502;
        throw err;
      }
      return parseFeed(await res.text());
    });
    cache.set(url, pending);
    pending.catch(() => cache.delete(url)); // never cache failures
    return { ...(await pending), cached: false };
  }

  return {
    search(input) {
      return request(buildSearchParams(input));
    },
    async getPaper(id) {
      if (!isValidArxivId(id)) throw new ValidationError('Invalid arXiv id');
      const result = await request(new URLSearchParams({ id_list: id, max_results: '1' }));
      return result.papers[0] || null;
    },
  };
}

module.exports = {
  CATEGORIES,
  SORTS,
  tokenize,
  buildSearchQuery,
  buildSearchParams,
  isValidArxivId,
  parseFeed,
  TTLCache,
  createThrottle,
  createArxivClient,
  ValidationError,
};
