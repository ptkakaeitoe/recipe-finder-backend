# recipe-finder-backend
Express.js backend for Recipe Finder. Stores a pantry, a recipe catalogue imported from
[TheMealDB](https://www.themealdb.com), and saved recipes in Supabase Postgres, and recommends
recipes based on what is in the pantry.

## Setup

1. Create a Supabase project. In the dashboard, open **SQL Editor**, paste the contents of
   [`supabase/schema.sql`](supabase/schema.sql), and run it. This creates the tables and a starter
   pantry (Chicken, Rice, Garlic, Egg). It is safe to run again; if you ran the first version of
   this schema, it replaces the old recipe tables and keeps the pantry.
2. Copy `.env.example` to `.env` and fill in `DATABASE_URL` (Supabase -> **Connect**) and `API_KEY`.
3. Install, import the recipes, and run:

   ```bash
   npm install
   npm run import-recipes             # ~800 recipes from TheMealDB, takes a minute or two
   npm start                          # http://localhost:3001
   ```

   `npm run import-recipes -- --dry-run` fetches and parses everything without touching the
   database and prints the counts and one parsed recipe. Re-running the import is safe: recipes
   are upserted by their TheMealDB id, and their ingredient lists are replaced.

## API

Every `/api` request needs the `x-api-key` header. Responses are JSON; errors are
`{ "error": "..." }` with status 400 (bad input), 401 (missing/wrong key), 404 (not found)
or 500. There is no user auth yet: the pantry and saved recipes are shared by everyone.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/ingredients` | Pantry items `[{id, name}]` |
| POST | `/api/ingredients` | Add `{name}` -> 201 `{id, name}` |
| PUT | `/api/ingredients/:id` | Rename `{name}` |
| DELETE | `/api/ingredients/:id` | Remove |
| GET | `/api/recommendations?limit=50` | Recipes matching the pantry (`match_percentage > 0`), best first. `limit` 1-100 |
| GET | `/api/recipes?search=&category=&limit=30&offset=0` | `{items, total}`; `search` matches recipe or ingredient names (case-insensitive); ordered by name. `limit` 1-100 |
| GET | `/api/categories` | Category names, sorted |
| GET | `/api/recipes/:id` | Full recipe: steps, tags, links, ingredients with `in_pantry` / `staple` |
| GET | `/api/saved` | Saved recipes, most recently saved first |
| PUT | `/api/saved/:recipeId` | Save (idempotent) -> `{saved: true}` |
| DELETE | `/api/saved/:recipeId` | Unsave (idempotent) -> `{saved: false}` |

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

## Deploying on Vercel

Set `DATABASE_URL` (use the **Transaction pooler** string, port 6543) and `API_KEY` in the
Vercel project's environment variables, then redeploy. Remove the old `DB_HOST`, `DB_PORT`,
`DB_USER`, `DB_PASSWORD` and `DB_NAME` variables. Run the import from your machine, not on Vercel.

## Recipe data

Recipe data and images come from [TheMealDB](https://www.themealdb.com), a free, crowd-sourced
recipe database. The import uses TheMealDB's public test API key (`1`), which is intended for
development and educational use only. A public release of the app needs a
[TheMealDB supporter key](https://www.themealdb.com/api.php): set
`MEALDB_API_BASE=https://www.themealdb.com/api/json/v2/<your-key>` before running the import.
