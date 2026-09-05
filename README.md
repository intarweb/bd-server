# bd-server

Bright Data Web Unlocker scraper for the home-cluster `web` backend.

- `POST /fetch` — molx-compatible single-URL scrape → rendered markdown/html
- `POST /v2/scrape` — Firecrawl-v2-compatible (Open WebUI native web loader)
- `GET  /health`
- `GET  /openapi.json`

Backed by Bright Data Web Unlocker (zone `mcp_unlocker`) with round-robin key
rotation across `BRIGHTDATA_KEYS_1..N`. Reddit URLs are refused (fleet doctrine —
reddit goes through the reddit MCP backend).

## Build / publish

CI (`docker-build.yml`) builds and pushes `ghcr.io/intarweb/bd-server:latest` on
every push to `main`.

## Runtime config (env)

- `PORT` (default 8080)
- `BRIGHTDATA_ZONE` (default `mcp_unlocker`)
- `BRIGHTDATA_KEYS_1..N` — Web Unlocker API keys (op:// refs resolved by op run)
