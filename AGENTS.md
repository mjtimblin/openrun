# OpenRun

## Local development

- Run commands from the indicated package directory. CI uses Python 3.13 and Node 22. Install with `uv sync --locked` in `backend/` and `npm ci` in `frontend/`.
- `backend/`: `OPENRUN_DATABASE_URL='' OPENRUN_DB=/tmp/openrun-dev.db OPENRUN_SCHEDULER=0 uv run --no-sync uvicorn app.main:app --reload`. The database URL overrides the SQLite path at import time; the scheduler defaults **on** and can sync real Garmin accounts.
- `frontend/`: `npm run dev` proxies `/api` to `127.0.0.1:8000`. Root `./run.sh` instead sources `.env` and serves `frontend/dist` through FastAPI. Its rebuild check watches `src/`, `public/` and `index.html`, so rebuild explicitly after dependency or build-config changes.

## Checks (`.github/workflows/ci.yml`)

- `backend/`: `uv run --no-sync ruff check .` then `uv run --no-sync python -m pytest -q`. Append a node ID to focus, e.g. `tests/test_i18n.py::test_catalogs_share_ids_and_placeholders`.
- `frontend/`: `npm run lint` → `npm run i18n:check` → `npm run test:garmin-auth` → `npm run test:units` → `npm run build` (`tsc -b` then Vite). Focus one test with `node --test --test-name-pattern='race form' scripts/test-unit-regressions.mjs`.

## Frontend UI (`frontend/src/`)

- React 19 + TypeScript + Vite. `main.tsx` imports Bootstrap 5 **utilities only**; `index.css` supplies the theme tokens and component styles. Do not import the full Bootstrap stylesheet.
- Prefer shared components before creating page-local markup: `design.tsx` wraps React Bootstrap (`Button`, `Card`, `Field`, `Stack`, `Inline`); `ui.tsx` provides `Sheet`, `Segmented`, `StatTile`, `Empty` and `Banner`.
- Use Lucide (`lucide-react`) through the `Icon` registry in `ui.tsx` and `components/IconButton.tsx` for labeled actions. Extend the registry for missing icons.
- Use Recharts for charts, MapLibre GL for maps (`components/RouteMap.tsx`) and dnd-kit for drag-and-drop (`components/dnd.tsx`).
- Default to **no page-level style overrides**. Use shared variants, Bootstrap utilities and `index.css` helpers (`.form-row`, `.form-grid`, `.form-hint`, `.form-actions`). Add reusable behavior to the shared component or stylesheet; scope any unavoidable page CSS to unique layout needs.

## Change boundaries

- Keep training logic in `backend/app/services.py` and `training/`. Derive paces from VDOT zone IDs. Cite training-rule sources in both the docstring and `docs/science.md` (see `CONTRIBUTING.md`). Use `app/clock.py` for athlete-local calendar days versus UTC elapsed time.
- The in-app coach and MCP share `app/ai/coach.py`’s `TOOLS` and `run_tool`. For measurement changes check `ai/tool_inputs.py`, `measurements.py` and `tool_results.py` together.
- Register athlete-owned SQLModel tables with `@tenant` and `user_id`. Outside request middleware use `tenancy.as_user(...)`; `tests/conftest.py` sets user 1, which can hide missing context.
- `app/db.py:init_db()` creates tables but auto-adds only **nullable** columns to existing tables. Handle other schema changes and backfills explicitly for SQLite and PostgreSQL.
- Keep saved message IDs stable. Pair English and Spanish IDs and named placeholders in `frontend/src/locales/{en,es}.ts` (`t`) or `backend/app/locales/{en,es}.py` (`_`, deferred `N_`). Use `frontend/src/routes.ts` helpers for localized hashes; internal tab IDs stay language-neutral.
