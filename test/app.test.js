const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { ValidationError } = require('../src/arxiv');

function fakeArxiv(overrides = {}) {
  return {
    search: async () => ({ total: 1, start: 0, perPage: 1, papers: [{ id: '2401.01234' }], cached: false }),
    getPaper: async (id) => (id === '2401.01234' ? { id } : null),
    ...overrides,
  };
}

async function withServer(arxiv, fn) {
  const server = createApp({ arxiv }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.close();
  }
}

test('GET /api/search returns results', async () => {
  await withServer(fakeArxiv(), async (base) => {
    const res = await fetch(`${base}/api/search?q=attention`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.papers[0].id, '2401.01234');
  });
});

test('validation errors become 400 with a message', async () => {
  const arxiv = fakeArxiv({
    search: async () => {
      throw new ValidationError('Enter a keyword');
    },
  });
  await withServer(arxiv, async (base) => {
    const res = await fetch(`${base}/api/search`);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'Enter a keyword');
  });
});

test('upstream failures hide internals', async () => {
  const arxiv = fakeArxiv({
    search: async () => {
      const e = new Error('socket hang up');
      e.status = 502;
      throw e;
    },
  });
  const origError = console.error;
  console.error = () => {};
  try {
    await withServer(arxiv, async (base) => {
      const res = await fetch(`${base}/api/search?q=x`);
      assert.equal(res.status, 502);
      assert.match((await res.json()).error, /Could not reach arXiv/);
    });
  } finally {
    console.error = origError;
  }
});

test('GET /api/paper returns 404 for unknown ids', async () => {
  await withServer(fakeArxiv(), async (base) => {
    assert.equal((await fetch(`${base}/api/paper?id=2401.01234`)).status, 200);
    assert.equal((await fetch(`${base}/api/paper?id=2501.99999`)).status, 404);
  });
});

test('serves the frontend', async () => {
  await withServer(fakeArxiv(), async (base) => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Scholarly Insight/);
  });
});
