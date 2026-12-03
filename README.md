# My Jobs Center

> A local-first job discovery workspace that turns a fragmented job search into a focused, trackable workflow.

My Jobs Center aggregates Product, Product Owner, and Business Analysis opportunities into one Arabic-first dashboard. It normalizes results from multiple providers, explains why a role may fit a profile, and keeps application tracking under the user's control.

![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)
![Dependencies](https://img.shields.io/badge/dependencies-minimal-2ea44f)
![Runtime](https://img.shields.io/badge/runtime-local--first-1f6feb)

## Case study

### The problem

Job discovery was spread across job boards, LinkedIn posts, company career pages, and regional platforms. The result was duplicated work, missed opportunities, and no reliable way to remember which roles had already been reviewed or applied to.

### The solution

I built a small local product that combines discovery, prioritization, and application tracking in one place. The system is intentionally transparent: the fit score is a keyword-based heuristic, the data stays local, and the user can inspect or edit the search configuration.

### Product outcomes

- One searchable workspace across international and regional job sources.
- Deduplication and normalized fields across inconsistent API responses.
- Explainable CV-fit scoring instead of an opaque recommendation.
- Filters for country, remote mode, source, company rating, and fit.
- Saved, applied, hidden, and notes states for the application pipeline.
- Quota-aware pulls to protect limited API plans.
- Upload multiple PDF/DOCX CVs and compare a role against the best matching profile.

## How it works

```mermaid
flowchart LR
  A[Search configuration] --> B[Local Node.js server]
  B --> C[RapidAPI providers]
  C --> D[Normalize and deduplicate]
  D --> E[Profile-fit heuristic]
  E --> F[Arabic-first dashboard]
  F --> G[Local tracking and notes]
```

The app runs on `127.0.0.1`, uses Node.js 18+ with two small parsing dependencies, and stores runtime data locally. A live pull requires the user's own RapidAPI key.

## Data sources

The current integrations and their RapidAPI hosts are documented in [API_SOURCES.md](API_SOURCES.md). The provider catalog is also available as machine-readable metadata in [apis.json](apis.json).

RapidAPI is only the access layer. Availability, pricing, quotas, and terms are controlled by the individual providers and may change.

## Quick start

### 1. Install Node.js

Install [Node.js 18 or newer](https://nodejs.org/).

### 2. Create your own API key

Create a [RapidAPI](https://rapidapi.com/) account, subscribe to the APIs you want to enable, then copy your personal key. Do not reuse someone else's key and do not commit it.

### 3. Configure the key

Copy `.env.example` to `.env` and replace the placeholder:

```text
RAPIDAPI_KEY=your-personal-key
```

`.env` is ignored by Git. The dashboard can still open without a key, but live pulls will require one.

### 4. Install dependencies

```powershell
npm install
```

The dependencies are used only to extract text from uploaded PDF and DOCX CV files.

### 5. Start the app

On Windows, double-click `start.bat`. It opens `http://localhost:4317`.

Or run:

```powershell
node server.js --open
```

## Project structure

```text
MyJobsCenter/
├── server.js             # Local server and provider integrations
├── index.html             # Main Arabic-first dashboard
├── dashboard.*            # Pull history and source dashboard
├── config.json            # Search and source configuration (no secret)
├── API_SOURCES.md         # Provider/source documentation
├── apis.json              # Machine-readable source metadata
├── .env.example           # Safe API-key setup template
├── package.json            # Minimal PDF/DOCX parsing dependencies
├── start.bat              # Windows launcher
└── data/                  # Local runtime data, ignored by Git
```

## Design decisions

| Decision | Why |
|---|---|
| Local-first | Keeps personal searches, notes, and CV-derived data on the user's machine. |
| Minimal dependencies | Keeps the runtime small while enabling PDF/DOCX CV extraction. |
| Explainable matching | Shows the keywords and signals behind a fit estimate. |
| Provider adapters | Lets each source be normalized into the same job model. |
| Quota-aware pulls | Avoids wasting limited monthly requests. |

## Limitations and responsible use

- API coverage, pricing, quotas, and response formats can change.
- Some providers return incomplete descriptions or approximate dates.
- The fit score is a prioritization aid, not a hiring or eligibility decision.
- Use the providers according to their terms, rate limits, robots rules, and applicable privacy laws.

## Roadmap

- Add automated tests for source normalization and deduplication.
- Add import/export for a user's local tracking data.
- Add provider health checks and clearer per-source error reporting.
- Add a small demo dataset and screenshots for portfolio presentations.

## License

MIT — see [LICENSE](LICENSE).
