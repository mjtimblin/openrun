# Using the coach from an MCP client

OpenRun ships a [Model Context Protocol](https://modelcontextprotocol.io) server. Connect it to an MCP client and chat with your coach there, using the client's model and subscription.

The MCP server exposes the same tools and evidence-based rules as the in-app coach. The client's model does the talking; OpenRun computes paces, plans and adjustments. What the coach changes (new workouts, moved sessions, race adjustments) appears in the app and is pushed to your watch.

## Nutrition

The in-app coach and MCP clients can read and change your food diary. Try “How much protein have I logged today?” or “Copy yesterday’s breakfast to today’s lunch.” Nutrition changes appear in OpenRun and do not sync to Garmin.

- `get_nutrition` returns a day's entries, totals, and effective targets. Missing nutrients are flagged; an empty diary does not establish zero intake. `update_nutrition_targets` sets or resets individual overrides.
- `search_foods` lists saved items when you omit `query`, or filters by name. Use `source: "custom"` for manually created foods, `"recipes"` for recipes, `"favorites"` for favorites, or `"library"` for all saved items. Pass `next_offset` as `offset` to continue. Only `source: "usda"` and `import_usda_food` send the query (name or barcode) to FoodData Central. Import a selected result by query and `fdc_id` to get a local `food_id`.
- `get_food` reads a local `food_id`. Recipes include the number of servings (`portions`) and ingredient quantities for the entire batch. Nutrients are per serving.
- `update_food` changes a custom food's name, serving, or individual nutrients. Omitted nutrients are preserved; use `clear` to mark a nutrient other than calories as unknown. `update_recipe` changes the name, yield, or ingredients. When changing ingredients, read the recipe first and supply the full replacement list using `food_id`, `quantity`, and `measure` when applicable. Edits recalculate logged meals and dependent recipes.
- `delete_food` removes a custom food or recipe from the library while preserving existing meals and recipe references. USDA imports cannot be edited or deleted with these tools.
- `create_food`, `create_recipe`, and `set_food_favorite` manage saved foods. `log_food`, `update_meal_entry` (including move and copy), and `delete_meal_entry` manage meals.

USDA nutrients are per 100 g. Log grams directly, or specify a measure index and the number of those portions. For example, for a measure labeled “1 cup”, `quantity: 0.5` logs half a cup. Custom foods and recipes use servings. Calories are kcal, sodium is mg, and other nutrients are grams.

## Get your token for direct HTTP or a hosted bridge

Direct HTTP requires a personal token on both a hosted instance and loopback. The stdio bridge to a hosted instance also needs a token; stdio connected to a local database does not.

In OpenRun: *Settings › Coach › Outside the app (MCP)* › **Generate token**. The token is shown once and can be regenerated or revoked there. It grants access to your OpenRun account, including tools that can change training data or send workouts to Garmin. One token is shared across all clients you configure; replacing or revoking it takes effect on their next request. Keep it in private client configuration. Send it in the `Authorization` header and use HTTPS for hosted connections.

## Direct HTTP connection

For a hosted instance configured with `OPENRUN_PUBLIC_URL=https://run.example.com`, copy the Streamable HTTP URL shown in Settings: **`https://run.example.com/api/mcp`**. Use the exact URL without a trailing slash. There is no local process to launch. The same endpoint supports the 2025 and 2026 Streamable HTTP protocols, with stateless JSON responses and no standalone SSE stream. A personal bearer token is required on every request. Without a public URL, native clients can also use `http://127.0.0.1:8000/api/mcp` on the same machine with a personal token.

### Gemini CLI

Add this to `~/.gemini/settings.json`, then check discovery with `/mcp`:

```json
{
  "mcpServers": {
    "openrun": {
      "httpUrl": "https://run.example.com/api/mcp",
      "headers": { "Authorization": "Bearer <personal-token>" }
    }
  }
}
```

Gemini CLI uses [`httpUrl`](https://geminicli.com/docs/tools/mcp-server/#configuration-properties) for Streamable HTTP (`url` selects the older SSE transport).

### Claude Code

Use the [HTTP transport](https://code.claude.com/docs/en/mcp#option-1-add-a-remote-http-server):

```bash
claude mcp add --transport http openrun https://run.example.com/api/mcp --header 'Authorization: Bearer <personal-token>'
```

Use private configuration or secret injection for the real token rather than putting it in shell history.

### Claude Desktop and Claude web

In **Customize → Connectors → Add custom connector**, enter the exact URL. Where **API key → Authorization: Bearer** is available, paste the raw personal token; Claude adds `Bearer` for you. See the [connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) for availability on your plan. Connections originate from Anthropic's cloud and require publicly reachable HTTPS on port 443, including for Claude Desktop. An organization-wide API key shares one OpenRun account; use individual connections for separate accounts. For localhost or a private LAN/VPN, Claude Desktop can use the stdio options below.

### Codex

In `config.toml`, configure the [Streamable HTTP server](https://developers.openai.com/codex/mcp#streamable-http-servers) and set `OPENRUN_MCP_TOKEN` in the environment where Codex runs:

```toml
[mcp_servers.openrun]
url = "https://run.example.com/api/mcp"
bearer_token_env_var = "OPENRUN_MCP_TOKEN"
```

The direct endpoint uses a pre-shared bearer token. Clients that require MCP OAuth discovery (such as authenticated ChatGPT web connectors) cannot use this setup.

## Stdio options

Use these configurations for a client that launches a local command, or for direct access to a local OpenRun database.

### Option A: Docker (nothing else to install)

```json
{
  "mcpServers": {
    "openrun": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "OPENRUN_URL", "-e", "OPENRUN_API_TOKEN",
               "ghcr.io/mandel2000/openrun:latest", "python", "-m", "app.mcp_server"],
      "env": { "OPENRUN_URL": "https://run.example.com", "OPENRUN_API_TOKEN": "or_…" }
    }
  }
}
```

Docker Desktop (or Docker Engine) must be running when the client starts.

### Option B: from a clone of this repository

```bash
git clone https://github.com/mandel2000/openrun.git
cd openrun/backend && uv sync --locked
```

```json
{
  "mcpServers": {
    "openrun": {
      "command": "/path/to/openrun/backend/.venv/bin/python",
      "args": ["-m", "app.mcp_server"],
      "env": { "PYTHONPATH": "/path/to/openrun/backend",
               "OPENRUN_URL": "https://run.example.com", "OPENRUN_API_TOKEN": "or_…" }
    }
  }
}
```

### Option C: OpenRun on the same computer

When OpenRun runs locally (`./run.sh`), leave out `OPENRUN_URL` and the token: the MCP server works directly on the local database (`~/.openrun/openrun.db`). *Settings › Coach* shows the exact paths. `OPENRUN_USER_ID` selects another user than the admin.

### Where to paste it

- **Claude Desktop**: *Settings › Developer › Edit Config* (`claude_desktop_config.json`), then restart Claude Desktop. OpenRun appears in the tools menu of a new chat.
- **Gemini CLI**: the same `mcpServers` block in `~/.gemini/settings.json`.
- **Any other MCP client** that supports stdio servers: same command, arguments and environment.

## Tools

| Area | Tools |
|---|---|
| Athlete | `get_athlete_profile`, `update_athlete_profile`, `calculate_vdot` |
| Plan and workouts | `get_plan_overview`, `get_workouts`, `generate_plan`, `create_workout`, `move_workout`, `delete_workout`, `add_extra_run`, `push_to_garmin` |
| Activities and fitness | `get_recent_activities`, `get_activity`, `get_training_load`, `get_personal_records`, `get_race_predictions` |
| Readiness and adaptation | `get_readiness`, `adapt_today_to_readiness`, `not_feeling_100`, `get_missed_sessions`, `reschedule_missed`, `report_break` |
| Races | `list_races`, `add_race`, `delete_race`, `get_race_strategy`, `search_race_calendar` |
| Food library | `search_foods`, `get_food`, `import_usda_food`, `create_food`, `create_recipe`, `update_food`, `update_recipe`, `delete_food`, `set_food_favorite` |
| Meals and targets | `get_nutrition`, `log_food`, `update_meal_entry`, `delete_meal_entry`, `update_nutrition_targets` |

Tools that replace the plan, add races or report a break tell the model to confirm with you first.

### Measurement contract

Call `get_athlete_profile` first. Its `units` legend describes training quantities; nutrition results include a separate `nutrient_units` legend. The profile's `contract_revision` is required for `update_athlete_profile`, `generate_plan`, `create_workout`, `add_extra_run`, `add_race` and `calculate_vdot` with `save: true`. If the revision changes, rediscover the profile and reconfirm the values before writing. There is no per-call unit override.

- Profile `weekly_km` is now `weekly_distance`; plan inputs are `current_weekly_distance`, `max_weekly_distance` and `longest_recent_run`.
- Extra runs use `distance`; distance steps use configured `duration_value` at every nesting level. Time steps still use seconds.
- Race distance is `distance` or a profile `event` ID; `add_race` also accepts an `external_id` and numbered `course_option` from the calendar. Plan goals, recent race events and workout zones use the IDs from the profile. Event references use exact distances.
- Results carry `units` and `contract_revision`, with configured quantities and labelled paces in place of raw metric fields and duplicate `display` objects. The ordinary web API is unchanged.

**Upgrade order:** update the OpenRun server first, then update or rebuild the stdio bridge and refresh the client's discovered tools. The hosted bridge now uses `/api/tools/v1/{name}` and checks the response version. The unversioned execution endpoint rejects requests; the new bridge fails closed against old servers. Direct HTTP stays at `/api/mcp`. After upgrading or changing units, start a fresh external conversation and read the profile again. External clients own their history, inputs and final prose; OpenRun cannot remove their old context or validate their independent replies.

### Review an individual activity

1. Call `get_recent_activities` and take the activity's internal OpenRun `id` (not its Garmin ID).
2. Call `get_activity` with that ID, for example:

   ```json
   {"activity_id": 42, "lap_offset": 0, "lap_limit": 100}
   ```

   Over the authenticated bridge endpoint: `POST /api/tools/v1/get_activity` with a body of
   `{"args": {"activity_id": 42, "lap_offset": 0, "lap_limit": 100}}` and your bearer token.
3. If `pagination.next_offset` is not null, request that offset to continue.

The same tool is available in the in-app coach, local MCP and remote MCP. It returns
an allowlisted activity summary, the actually linked planned workout, recorded laps
(including short/zero-distance laps), and the website's **Actual vs plan** comparison.
No GPS, streams or synthetic distance splits are returned. `activity_id` must be a
positive integer, `lap_offset` a nonnegative integer, and `lap_limit` an integer from
1 to 100 (defaults: 0 and 100). Invalid, missing and inaccessible IDs do not trigger
provider access; inaccessible and nonexistent activities have the same not-found error.

The `units` legend applies to `activity`, `planned_workout` and `laps`. Each lap's
`target_pace` is a labelled string, fastest first. `dev_pct` is positive for faster-than-target and negative
for slower-than-target, exactly as on the website; null means not scored.

`analysis.status` / `reason` distinguish available comparisons, unscored easy sessions,
missing links, unsupported sources/sports, no recorded laps, and provider failures.
A provider outage returns the available summary with a warning, not a pretend empty
successful analysis. Cached laps remain usable offline, and changed links/steps are
re-compared without fetching Garmin. Only analysis cache data is persisted; this tool
does not adapt training, change VDOT, or upload anything. Website refresh still refetches.

`pagination` contains `total`, `returned`, `offset`, `next_offset` and `truncated`.
Analysis aggregates always describe the **whole activity**, not the current lap page.
The UTF-8 JSON response stays below 55,000 bytes; `truncated: true` means the requested
page was shortened to fit, so continue at `next_offset`. Exceptionally oversized
summary or individual lap content returns a tool error rather than invalid JSON or
an unadvanceable continuation.

## Troubleshooting

- **401**: check the personal bearer token. A session cookie, the server-wide token, and trusted localhost access are not valid at `/api/mcp`. If you use a stdio bridge, also check `OPENRUN_URL` is the base URL without `/api/mcp`.
- **421**: check that the proxy preserves `Host` and that it matches `OPENRUN_PUBLIC_URL`. A request with an unapproved `Origin` receives **403**.
- **Nothing appears in Claude Desktop**: check the JSON is valid and restart the app; Claude Desktop's MCP log shows the server's errors.
- **Docker option is slow the first time**: the image is downloaded once (~500 MB).
