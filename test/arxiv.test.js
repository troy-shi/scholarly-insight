const test = require('node:test');
const assert = require('node:assert/strict');
const {
  tokenize,
  buildSearchQuery,
  buildSearchParams,
  isValidArxivId,
  parseFeed,
  TTLCache,
  createThrottle,
  createArxivClient,
} = require('../src/arxiv');

const SAMPLE_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns="http://www.w3.org/2005/Atom">
  <opensearch:totalResults>42</opensearch:totalResults>
  <opensearch:startIndex>10</opensearch:startIndex>
  <opensearch:itemsPerPage>1</opensearch:itemsPerPage>
  <entry>
    <id>http://arxiv.org/abs/2401.01234v3</id>
    <title>Attention Is
      Still All You Need</title>
    <updated>2024-03-02T00:00:00Z</updated>
    <published>2024-01-03T00:00:00Z</published>
    <summary>  We revisit   attention. </summary>
    <link href="https://arxiv.org/abs/2401.01234v3" rel="alternate" type="text/html"/>
    <link href="https://arxiv.org/pdf/2401.01234v3" rel="related" type="application/pdf" title="pdf"/>
    <category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
    <arxiv:primary_category term="cs.CL"/>
    <arxiv:comment>12 pages</arxiv:comment>
    <author><name>Ada Lovelace</name></author>
  </entry>
</feed>`;

test('tokenize strips query syntax characters', () => {
  assert.deepEqual(tokenize(' graph  "neural" (nets): '), ['graph', 'neural', 'nets']);
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize("O'Brien x-ray 3.5"), ["O'Brien", 'x-ray', '3.5']);
});

test('buildSearchQuery combines fields with AND', () => {
  assert.equal(
    buildSearchQuery({ q: 'graph networks', author: 'Hinton', category: 'cs.LG' }),
    'all:graph AND all:networks AND au:Hinton AND cat:cs.LG'
  );
  assert.equal(buildSearchQuery({ title: 'attention' }), 'ti:attention');
});

test('buildSearchQuery adds a submitted-date range', () => {
  assert.equal(
    buildSearchQuery({ q: 'llm', from: '2024-01-01', to: '2024-02-29' }),
    'all:llm AND submittedDate:[202401010000 TO 202402292359]'
  );
  assert.equal(buildSearchQuery({ q: 'llm', from: '2024-01-01' }), 'all:llm AND submittedDate:[202401010000 TO 209912312359]');
  assert.equal(buildSearchQuery({ q: 'llm', to: '2010-05-01' }), 'all:llm AND submittedDate:[199101010000 TO 201005012359]');
});

test('buildSearchQuery rejects bad dates and reversed ranges', () => {
  assert.throws(() => buildSearchQuery({ q: 'x', from: '2023-02-29' }), /Invalid date/);
  assert.throws(() => buildSearchQuery({ q: 'x', from: '01/02/2024' }), /Invalid date/);
  assert.throws(() => buildSearchQuery({ q: 'x', from: '2024-03-01', to: '2024-01-01' }), /before/);
  assert.throws(() => buildSearchQuery({ from: '2024-01-01' }), { status: 400 }); // a date alone is not a query
});

test('buildSearchQuery rejects empty input and unknown categories', () => {
  assert.throws(() => buildSearchQuery({}), { status: 400 });
  assert.throws(() => buildSearchQuery({ category: 'cs.FAKE' }), /Unknown category/);
});

test('buildSearchParams clamps paging and maps sort', () => {
  const p = buildSearchParams({ q: 'x', start: '-5', limit: '999', sort: 'newest' });
  assert.equal(p.get('start'), '0');
  assert.equal(p.get('max_results'), '50');
  assert.equal(p.get('sortBy'), 'submittedDate');
  assert.equal(p.get('sortOrder'), 'descending');
  assert.equal(buildSearchParams({ q: 'x', sort: 'bogus' }).get('sortBy'), 'relevance');
});

test('isValidArxivId accepts new and old style ids', () => {
  assert.ok(isValidArxivId('2401.01234'));
  assert.ok(isValidArxivId('2401.01234v2'));
  assert.ok(isValidArxivId('hep-th/9901001'));
  assert.ok(isValidArxivId('math.GT/0309136v1'));
  assert.ok(!isValidArxivId('../etc/passwd'));
  assert.ok(!isValidArxivId(''));
});

test('parseFeed normalizes an Atom entry', () => {
  const result = parseFeed(SAMPLE_FEED);
  assert.equal(result.total, 42);
  assert.equal(result.start, 10);
  assert.equal(result.papers.length, 1);
  const p = result.papers[0];
  assert.equal(p.id, '2401.01234');
  assert.equal(p.version, 3);
  assert.equal(p.title, 'Attention Is Still All You Need');
  assert.equal(p.summary, 'We revisit attention.');
  assert.deepEqual(p.authors, ['Ada Lovelace']);
  assert.equal(p.primaryCategory, 'cs.CL');
  assert.deepEqual(p.categories, ['cs.CL', 'cs.LG']);
  assert.equal(p.comment, '12 pages');
  assert.equal(p.absUrl, 'https://arxiv.org/abs/2401.01234v3');
  assert.equal(p.pdfUrl, 'https://arxiv.org/pdf/2401.01234v3');
});

test('parseFeed handles empty result sets', () => {
  const xml = SAMPLE_FEED.replace(/<entry>[\s\S]*<\/entry>/, '').replace('>42<', '>0<');
  assert.deepEqual(parseFeed(xml).papers, []);
});

test('TTLCache expires and evicts oldest entries', async () => {
  const cache = new TTLCache({ ttlMs: 20, max: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('c', 3);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('c'), 3);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(cache.get('c'), undefined);
});

test('throttle spaces out calls', async () => {
  const throttle = createThrottle(40);
  const times = [];
  const t0 = Date.now();
  await Promise.all([1, 2, 3].map(() => throttle(async () => times.push(Date.now() - t0))));
  assert.ok(times[1] - times[0] >= 35, `gap was ${times[1] - times[0]}ms`);
  assert.ok(times[2] - times[1] >= 35, `gap was ${times[2] - times[1]}ms`);
});

test('client caches identical searches', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, text: async () => SAMPLE_FEED };
  };
  const client = createArxivClient({ fetchImpl, minIntervalMs: 0 });
  const first = await client.search({ q: 'attention' });
  const second = await client.search({ q: 'attention' });
  assert.equal(calls, 1);
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
});

test('client shares one upstream call between concurrent identical searches', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, text: async () => SAMPLE_FEED };
  };
  const client = createArxivClient({ fetchImpl, minIntervalMs: 0 });
  const results = await Promise.all([client.search({ q: 'a' }), client.search({ q: 'a' })]);
  assert.equal(calls, 1);
  assert.deepEqual(results.map((r) => r.cached), [false, true]);
});

test('client surfaces upstream errors as 502 and does not cache them', async () => {
  let ok = false;
  const client = createArxivClient({
    fetchImpl: async () => (ok ? { ok: true, text: async () => SAMPLE_FEED } : { ok: false, status: 503 }),
    minIntervalMs: 0,
  });
  await assert.rejects(client.search({ q: 'x' }), { status: 502 });
  ok = true;
  assert.equal((await client.search({ q: 'x' })).cached, false);
});
