// Express app: a thin REST layer over the arXiv client, plus the static frontend.

const path = require('path');
const express = require('express');
const { CATEGORIES, SORTS, createArxivClient } = require('./arxiv');

function createApp({ arxiv = createArxivClient() } = {}) {
  const app = express();
  app.disable('x-powered-by');

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/categories', (req, res) => {
    res.json({ categories: CATEGORIES, sorts: Object.keys(SORTS) });
  });

  // GET /api/search?q=&title=&author=&category=&from=&to=&sort=&start=&limit=
  app.get('/api/search', async (req, res, next) => {
    try {
      const { q, title, author, category, from, to, sort, start, limit } = req.query;
      const result = await arxiv.search({ q, title, author, category, from, to, sort, start, limit });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/paper?id=2401.01234
  app.get('/api/paper', async (req, res, next) => {
    try {
      const paper = await arxiv.getPaper(String(req.query.id || ''));
      if (!paper) return res.status(404).json({ error: 'Paper not found' });
      res.json({ paper });
    } catch (err) {
      next(err);
    }
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  app.use(express.static(path.join(__dirname, '..', 'public')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || (err.name === 'TimeoutError' ? 504 : 500);
    if (status >= 500) console.error(err);
    res.status(status).json({
      error: status >= 500 ? 'Could not reach arXiv right now. Please try again.' : err.message,
    });
  });

  return app;
}

module.exports = { createApp };
