# Scholarly Insight

A web application for searching, browsing and saving scholarly articles from
[arXiv](https://arxiv.org), built for the NYU Tandon Fall 2026 LeetCode Bootcamp
final project.

## Features

- **Search and filter**: keywords, title, author, subject category and submission
  date range, sorted by relevance, newest, oldest or most recently updated, with
  pagination.
- **Follow and get new-paper alerts**: follow any search, author or field. The
  Following tab checks arXiv and shows how many papers appeared since you last
  looked; opening a feed marks those papers **New**.
- **Article details**: full abstract, every author (click one to see more of their
  papers), categories, comments, journal reference, DOI, and PDF / arXiv links.
- **Latest by field**: the newest submissions in 22 fields (Machine Learning,
  Computer Vision, NLP, Quantum Physics and more).
- **Saved papers**: bookmark papers and export all of them as BibTeX.
- **Reading history**: the last 50 papers you opened.
- **One-click citation**: copy a BibTeX entry for any paper.

## Architecture

```
Browser (public/)  ──►  Express API (src/app.js)  ──►  arXiv API (Atom XML)
  hash router            /api/search                     export.arxiv.org
  localStorage           /api/paper
  (saved, history,       /api/categories
   followed feeds)
                         │
                         └─ src/arxiv.js: query builder, XML → JSON parser,
                            10-minute LRU cache, 3-second request throttle
```

Why a backend? The arXiv API does not send CORS headers, so a browser cannot
call it directly. The server also:

- **sanitizes input** into arXiv's query syntax (`all:`, `ti:`, `au:`, `cat:`,
  `submittedDate:[… TO …]`), so quotes or parentheses typed by a user cannot break
  the query, and impossible dates (e.g. 2023-02-29) are rejected with a clear message;
- **parses Atom XML into clean JSON** for the frontend;
- **respects arXiv's rate limit** (one request every 3 seconds) with a queue;
- **caches results** for 10 minutes, so paging back and repeat searches are instant;
  the cache stores in-flight promises, so identical concurrent requests share one
  upstream call, and failures are never cached.

How "new paper" alerts work: each followed feed stores the submission time of the
newest paper you have seen. A check fetches the feed's 50 newest papers and counts
those submitted later. Viewing the feed sorted by newest moves that mark forward.

## Run locally

Requires Node.js 18 or newer.

```bash
npm install
npm start          # http://localhost:3000
npm test           # 19 unit and API tests
```

## Project structure

```
src/arxiv.js      arXiv client: query building, parsing, cache, throttle
src/app.js        Express routes and error handling
src/server.js     entry point
public/           static frontend (HTML, CSS, vanilla JS)
test/             node:test unit and HTTP tests
```

## Acknowledgement

Thank you to arXiv for use of its open access interoperability.
