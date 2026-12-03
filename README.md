# recipe-finder-backend
Express.js backend for Recipe Finder. Stores a recipe catalogue imported from
[TheMealDB](https://www.themealdb.com) and each signed-in user's pantry and saved recipes in
Supabase Postgres, and recommends recipes based on what is in the pantry. Users sign in with
Supabase Auth; guests can browse and get recommendations without an account.

## Setup

1. Create a Supabase project. In the dashboard, open **SQL Editor**, paste the contents of
   [`supabase/schema.sql`](supabase/schema.sql), and run it. This creates the tables and row level
   security policies. It is safe to run again, and it upgrades a database created by an earlier
   version of the file (see [Upgrading to per-user data](#upgrading-to-per-user-data)).
2. Copy `.env.example` to `.env` and fill in `DATABASE_URL` (Supabase -> **Connect**) and
   `SUPABASE_URL` (Supabase -> **Project Settings** -> **API**; defaults to the Recipe Finder
   project).
3. Install, import the recipes, and run:

   ```bash
   npm install
   npm run import-recipes             # ~800 recipes from TheMealDB, takes a minute or two
   npm start                          # http://localhost:3001
   ```

   `npm run import-recipes -- --dry-run` fetches and parses everything without touching the
   database and prints the counts and one parsed recipe. Re-running the import is safe: recipes
   are upserted by their TheMealDB id, and their ingredient lists are replaced.

## Authentication

The app signs users in with Supabase Auth (email + password) and sends the session's access
token on every request:

```
Authorization: Bearer <Supabase access token>
```

The backend verifies the token's signature against the project's public keys
(`<SUPABASE_URL>/auth/v1/.well-known/jwks.json`, fetched once and cached), its issuer
(`<SUPABASE_URL>/auth/v1`), audience (`authenticated`) and expiry. No Supabase secret is needed.

- **Signed in** (valid token): the pantry and saved recipes are the user's own, stored in the
  database. Every pantry and saved query is filtered by the token's user id; another user's
  ingredient id returns 404.
- **Guest** (no `Authorization` header): there is no account. The app keeps the guest's pantry
  and saved recipe ids on the device. Guests can call the catalogue endpoints
  (`/api/recommendations`, `/api/recipes`, `/api/recipes/:id`, `/api/categories`) and pass their
  pantry as a query parameter: `pantry=Chicken&pantry=Rice` or `pantry=Chicken,Rice` (trimmed,
  deduplicated case-insensitively, at most 200 items of 100 characters, else 400). `is_saved` is
  always `false` for guests. Every other `/api` route returns 401.
- **Invalid or expired token**: 401 `{"error": "Sign in required"}` on every `/api` route,
  including the catalogue ones. The backend never falls back to guest mode for a bad token, so
  the app knows to refresh the session (or sign out). If the signing keys cannot be fetched, the
  response is 503.

When a guest signs in, the app sends its on-device data to `POST /api/import` once, then
switches to the signed-in endpoints.

## API

Responses are JSON; errors are `{ "error": "..." }` with status 400 (bad input), 401 (sign in
required), 404 (not found), 409 (duplicate) or 500. "Auth" is the access the route needs.

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/api/ingredients` | user | Your pantry `[{id, name}]` |
| POST | `/api/ingredients` | user | Add `{name}` -> 201 `{id, name}`; 409 `{"error": "Already in your pantry"}` if the name is already there (case-insensitive, trimmed) |
| PUT | `/api/ingredients/:id` | user | Rename `{name}`; 409 if the new name is already in your pantry |
| DELETE | `/api/ingredients/:id` | user | Remove one |
| DELETE | `/api/ingredients` | user | Clear your pantry -> `{deleted: n}` |
| GET | `/api/recommendations?limit=50` | optional | Recipes matching the pantry (`match_percentage > 0`), best first. `limit` 1-100. Guests: `pantry` param |
| GET | `/api/recipes?search=&category=&limit=30&offset=0` | optional | `{items, total}`; `search` matches recipe or ingredient names (case-insensitive); ordered by name. `limit` 1-100. Guests: `pantry` param |
| GET | `/api/recipes?ids=3,17` | optional | `{items, total}`: exactly these recipes in the given order (`ids=3&ids=17` also works; at most 100; unknown ids are skipped; other filters are ignored). Used for a guest's saved list |
| GET | `/api/categories` | optional | Category names, sorted |
| GET | `/api/recipes/:id` | optional | Full recipe: steps, tags, links, ingredients with `in_pantry` / `staple`. Guests: `pantry` param |
| GET | `/api/saved` | user | Your saved recipes, most recently saved first |
| PUT | `/api/saved/:recipeId` | user | Save (idempotent) -> `{saved: true}` |
| DELETE | `/api/saved/:recipeId` | user | Unsave (idempotent) -> `{saved: false}` |
| POST | `/api/import` | user | Merge guest data `{pantry: string[], saved: number[]}` into your account; duplicates and unknown recipe ids are skipped; one transaction -> `{pantry_added, saved_added}`. At most 200 pantry names (100 characters each) and 1000 recipe ids |
| DELETE | `/api/account` | user | Delete your pantry, saved recipes and Supabase auth user -> `{deleted: true}`. The access token keeps verifying until it expires, but writes with it then return 401; the app should sign out right away |

List endpoints return `RecipeSummary` objects:
`{id, name, category, area, image_url, total_ingredients, available_count, missing_ingredients, match_percentage, is_saved}`.

### Pantry matching

A recipe ingredient counts as available when every word of a pantry item appears in its name
(case-insensitive, plurals folded): "Chicken" matches "Chicken Thighs", "Egg" matches "Egg Yolks",
"Tomato" matches "Cherry Tomatoes". Ingredients that are a different product made from the
pantry item do not match: "Rice" does not match "Rice Vinegar" or "Rice Noodles", "Chicken" does
not match "Chicken Stock" (see `DERIVED_WORDS` in [`lib/matching.js`](lib/matching.js)).
Water, salt, pepper and black pepper are staples: they are listed with `staple: true` but left
out of the counts, the match percentage and the missing list.

## Supabase Auth settings

In the Supabase dashboard -> **Authentication**:

- **Sign In / Providers** -> **Email**: enabled. Choose whether new users must confirm their
  email before they can sign in ("Confirm email").
- **URL Configuration**: set the Site URL / redirect URLs the app uses for confirmation and
  password-reset links.
- The project must use asymmetric JWT signing keys (**Project Settings** -> **JWT Keys**; this
  project uses ES256). Legacy HS256 (shared secret) tokens are rejected by this backend.

Anonymous sign-ins are not used: guests have no Supabase account.

## Upgrading to per-user data

Databases created before sign-in had a shared pantry and shared saved recipes. Run
[`supabase/migrations/2026-12-01-per-user.sql`](supabase/migrations/2026-12-01-per-user.sql)
(or the whole `schema.sql`, which includes the same steps) in the SQL Editor before deploying
this backend. It deletes the old ownerless pantry rows and saved recipes, adds `user_id` to both
tables, and adds the row level security policies. The recipe catalogue is kept.

The backend connects as the `postgres` role, which bypasses RLS and filters by user itself. The
policies are defense in depth for direct access with the public Supabase keys: signed-in users
can read and change only their own pantry and saved recipes and can read the catalogue; the
`anon` role can read nothing.

## Deploying on Vercel

Set `DATABASE_URL` (use the **Transaction pooler** string, port 6543) and `SUPABASE_URL` in the
Vercel project's environment variables, then redeploy. Remove the old `DB_HOST`, `DB_PORT`,
`DB_USER`, `DB_PASSWORD` and `DB_NAME` variables. Run the import from your machine, not on Vercel.

## Recipe data

Recipe data and images come from [TheMealDB](https://www.themealdb.com), a free, crowd-sourced
recipe database. The import uses TheMealDB's public test API key (`1`), which is intended for
development and educational use only. A public release of the app needs a
[TheMealDB supporter key](https://www.themealdb.com/api.php): set
`MEALDB_API_BASE=https://www.themealdb.com/api/json/v2/<your-key>` before running the import.
