# Connecting a chat assistant (MCP)

Sous exposes a stateless MCP endpoint over HTTP at `/api/mcp`. Any chat assistant or MCP client that can connect to a remote HTTP MCP server and send an `Authorization: Bearer <token>` header can read your kitchen's shelf and household note, queue recipes for your tablet, and read and update the cook log, pantry, shopping list, and saved ideas.

**Connecting by signing in is not built.** There is no OAuth flow or browser login screen for chat clients. Clients connect with a per-kitchen bearer token instead.

## Getting a token

Every token belongs to one kitchen and is shown once when created.

1. **In the app (sign-in mode):** an owner opens **Settings** (`/kitchen/settings`), enters a label under **Sending tokens**, and selects **Make token**. Copy the token immediately.
2. **From the server CLI:**

```sh
pnpm --dir app kitchens token create --kitchen home --label "Chat assistant"
```

In single-kitchen mode (`SOUS_SIGN_IN=off`), export `SOUS_SIGN_IN=off` before running the CLI command because the `home` kitchen has no members.

You can revoke a token at any time from **Settings** or with `pnpm --dir app kitchens token revoke --id <token-uuid>`.

## Client configuration

Point your MCP client at:

- **URL:** `https://sous.example.com/api/mcp`
- **Transport:** HTTP (`POST` with JSON-RPC 2.0)
- **Header:** `Authorization: Bearer sous_example_token_replace_me`

Example JSON configuration for clients that take a server URL and headers:

```json
{
  "mcpServers": {
    "sous-kitchen": {
      "url": "https://sous.example.com/api/mcp",
      "headers": {
        "Authorization": "Bearer sous_example_token_replace_me"
      }
    }
  }
}
```

## Available tools

| Tool | What it does | Arguments |
| --- | --- | --- |
| `list_shelf` | Lists the recipe packs and recipe summaries visible to the token's kitchen (registered shelf packs plus packs owned by or shared with the kitchen). | None |
| `get_kitchen_context` | Returns the kitchen's name and its "About my kitchen" household note from Settings. | None |
| `read_cook_log` | Returns the kitchen's recent cook log entries, newest first. | `limit` (optional integer, 1 to 100, default 20) |
| `queue_recipe` | Queues a recipe into the token's kitchen using the same validation as `POST /api/kitchen-queue`. | Either `{ "packId", "recipeId" }` (or `{ "pack": "<packId>/<recipeId>" }`) or `{ "recipeData": { "name", ... } }` |
| `get_pack_authoring_guide` | Returns the Pack Format v0.7 specification, allowed `commons:`/`state:` reference ids, reserved pack ids, and owned collection count. | None |
| `save_pack` | Creates or updates an owned recipe collection on the kitchen's shelf (validates schema, refs, and cook-mode compatibility). | `{ "pack": { "id", "title", "version", "creator", "recipes": [...] } }` |
| `list_unrated_cooks` | Lists recent unrated cook log entries for the token's kitchen, newest first (at most 100). | `days` (optional integer, 0 to 14, default 1; kitchen days before today) |
| `rate_cook` | Sets or updates the 1 to 5 rating on a cook log entry (closing the tablet's rating prompt) and optionally appends a note on a new line. | `{ "entryId", "rating", "note"? }` (`entryId` UUID, `rating` integer 1 to 5, optional non-blank `note`; combined note at most 500 characters) |
| `add_cook_note` | Appends a note to a cook log entry on a new line without changing its rating or closing the rating prompt. | `{ "entryId", "note" }` (`entryId` UUID, non-blank `note`; combined note at most 500 characters) |
| `log_cook` | Logs a cook made without the tablet; refuses a second log of the same dish on the same kitchen day with `already_logged` and the existing `entryId`. | `{ "recipeTitle", "rating"?, "note"?, "cookedAt"? }` (`recipeTitle` 1 to 200 characters, optional `rating` 1 to 5, optional `note` 1 to 500 characters, optional `cookedAt`; see the notes on `log_cook` below) |
| `read_pantry` | Returns the kitchen's pantry sections and lines in order, marking which sections hold food. | None |
| `add_pantry_items` | Adds lines to the closest food pantry section, skipping lines already in a food section or repeated in the same call. | `{ "items": [{ "text", "section"? }] }` (1 to 50 items; `text` 1 to 200 characters, optional `section` 1 to 100 characters) |
| `change_pantry_items` | Replaces or removes matching lines in food pantry sections (non-food sections are never changed) and reports lines not found. | `{ "changes": [{ "line", "newText"?, "section"? }] }` (1 to 50 changes; `line` 1 to 200 characters, optional non-blank `newText` 1 to 200 characters to replace or omit to remove, optional `section` 1 to 100 characters) |
| `read_shopping_list` | Returns the kitchen's shopping list items in order (`raw`, `item`, `forRecipe`). | None |
| `add_shopping_items` | Adds items to the shopping list, stripping any leading bullet glyph and skipping items already on the list. | `{ "items": [{ "item", "forRecipe"? }] }` (1 to 50 items; `item` 1 to 200 characters, optional `forRecipe` up to 200 characters or null) |
| `remove_shopping_item` | Removes a matching item from the shopping list, stripping any leading bullet glyph first (as the tablet does). | `{ "item" }` (`item` 1 to 200 characters) |
| `clear_shopping_list` | Empties the shopping list only when `confirm` is the boolean `true`. | `{ "confirm": true }` |
| `read_ideas` | Returns the kitchen's saved recipe ideas in order, trimmed with blank lines dropped. | None |
| `add_idea` | Appends a recipe idea if an equal idea (ignoring case and surrounding space) is not already saved. | `{ "text" }` (`text` 1 to 500 characters on one line; a line break is refused) |
| `remove_idea` | Removes the first saved recipe idea (by position) equal to `text`, ignoring case and surrounding space. | `{ "text" }` (`text` 1 to 500 characters on one line; a line break is refused) |

Notes on `log_cook`:

- **`cookedAt` is read in the kitchen's day,** the zone in `NEXT_PUBLIC_KITCHEN_TZ` (`docs/environment.md`), never the server's. A date alone (`"2026-12-12"`) means that kitchen day: it is stored at the kitchen's noon, or at the current time when it is today. A date-time with `Z` or an offset (`"2026-12-12T23:30:00Z"`, `"2026-12-12T18:30-05:00"`) is that instant; one without (`"2026-12-12T18:30"`) is read on the kitchen's wall clock. Left out, it is now.
- Refused with `invalid_arguments`: a date or time that would roll over (`2026-02-31`, `24:00`, an offset of `+24:00`), a year before 2000, a day after today in the kitchen, and a time more than 5 minutes ahead.
- The same-day check and the insert are one transaction under the same lock as the tablet's cook-log writes (`pg_advisory_xact_lock(hashtext('cook_log:' || kitchenId))`), so a tablet Done and a `log_cook` of the same dish at the same moment leave one entry.

Notes on `queue_recipe`:

- The bearer token always determines the kitchen. Any `targetUser` field is refused, and any extra kitchen field is ignored.
- Supplied recipes (`recipeData`) need `name` and at least one ingredient or step. Leaving out `serves` runs a serving estimate metered against the kitchen's monthly AI allowance.

## A kitchen agent's evening rating loop

Each evening, the agent first calls `POST /api/kitchen-queue/sweep` with the same kitchen bearer token so any cook left idle on the tablet's last screen is finished and written to the cook log. It then calls `list_unrated_cooks` to find recent cooks with no rating and skips any entry it has already asked the household about. The app does not record which cooks an agent has asked about, so the agent keeps its own record keyed by each cook's `id`. When someone answers with a rating or a note, the agent calls `rate_cook` or `add_cook_note` to save it, or `log_cook` if they mention a dish made without the tablet.

## Protocol, errors, and rate limits

- **Supported JSON-RPC methods:** `initialize`, `tools/list`, `tools/call`, and notifications such as `notifications/initialized` (which return HTTP `202` with an empty body).
- **HTTP methods:** `POST` handles JSON-RPC requests. `GET` and `DELETE` return `405 Method not allowed` after checking auth and rate limits.
- **Auth:** missing, unknown, or revoked bearer tokens return HTTP `401 {"error":"Unauthorized"}`.
- **Tool error codes:** refused calls to the cook log, pantry, shopping list, and ideas tools return an MCP tool error (`isError: true`) with JSON `{ "error": "<code>", "message": "<plain words>" }`:
  - `invalid_arguments`: a required argument is missing, has the wrong type, or is out of range, or any argument holds a NUL character (U+0000) (nothing is written).
  - `not_found`: the cook `entryId` does not belong to the token's kitchen (unknown ids and another kitchen's ids return the same error).
  - `note_too_long`: appending the note to the cook's existing note would exceed 500 characters (nothing is written, rating included).
  - `already_logged`: `log_cook` found an entry for the same dish on the same kitchen day (includes `entryId` so the agent can rate that entry instead).
  - `not_connected`: the hook the tool needs (`pantry`, `shopping-list`, or `ideas`) is switched off in `app/src/lib/hooks/connected.ts`.
- **Rate limit:** `/api/mcp` shares a per-kitchen sliding-window limit with `/api/kitchen-queue`, `/api/kitchen-queue/sweep`, and `/api/packs` (default 120 requests per minute, configurable via `SOUS_WEBHOOK_RATE_LIMIT_PER_MIN`). Requests past the limit return HTTP `429 {"error":"rate_limit_exceeded", ...}` with a `Retry-After` header.
