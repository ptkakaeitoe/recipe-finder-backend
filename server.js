
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const db = require("./db");
const { buildPantryMatcher, summarizeMatch, isStaple } = require("./lib/matching");
const { requireUser, optionalUser } = require("./lib/auth");

const app = express();

app.use(cors());
app.use(express.json());

// Test server
app.get("/", (req, res) => {
    res.send("Recipe Finder Backend is running!");
});

// Auth: signed-in users send `Authorization: Bearer <Supabase access token>`.
// - Pantry, saved, import and account routes require it (requireUser) and are
//   scoped to req.user.id.
// - Catalogue routes (recommendations, recipes, categories) also work for
//   guests without a token (optionalUser): a guest's pantry comes from the
//   `pantry` query parameter and is_saved is always false. A present but
//   invalid/expired token is still 401.

// Postgres error codes
const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";

// The token is valid but its user no longer exists (account deleted while an
// access token was still unexpired): treat it like a signed-out request.
function isMissingUser(error) {
    return error && error.code === FOREIGN_KEY_VIOLATION && /user_id/.test(error.constraint || error.detail || "");
}

const MAX_PANTRY_ITEMS = 200;
const MAX_NAME_LENGTH = 100;

function validIngredientName(name) {
    return typeof name === "string" && name.trim() !== "" && name.trim().length <= MAX_NAME_LENGTH;
}

// ---------------------------------------------------------------------------
// Pantry ingredients (per user)
// ---------------------------------------------------------------------------

// READ - Display all ingredients
app.get("/api/ingredients", requireUser, async (req, res) => {
    try {
        const { rows } = await db.query(
            "SELECT id, name FROM ingredients WHERE user_id = $1 ORDER BY id",
            [req.user.id]
        );
        res.json(rows);
    } catch (error) {
        console.error(error);
        res.status(500).json({
            error: "Failed to retrieve ingredients"
        });
    }
});

// CREATE - Add ingredient
app.post("/api/ingredients", requireUser, async (req, res) => {
    try {
        const { name } = req.body || {};

        if (!validIngredientName(name)) {
            return res.status(400).json({
                error: "Enter a valid ingredient name"
            });
        }

        const { rows } = await db.query(
            "INSERT INTO ingredients (user_id, name) VALUES ($1, $2) RETURNING id, name",
            [req.user.id, name.trim()]
        );

        res.status(201).json(rows[0]);
    } catch (error) {
        if (error.code === UNIQUE_VIOLATION) {
            return res.status(409).json({ error: "Already in your pantry" });
        }
        if (isMissingUser(error)) {
            return res.status(401).json({ error: "Sign in required" });
        }
        console.error(error);
        res.status(500).json({ error: "Failed to add ingredient" });
    }
});

// UPDATE - Edit ingredient
app.put("/api/ingredients/:id", requireUser, async (req, res) => {
    try {
        const { id } = req.params;

        if (parseId(id) === null) {
            return res.status(404).json({
                error: "Ingredient not found"
            });
        }
        const { name } = req.body || {};

        if (!validIngredientName(name)) {
            return res.status(400).json({
                error: "Enter a valid ingredient name"
            });
        }

        const result = await db.query(
            "UPDATE ingredients SET name = $1 WHERE id = $2 AND user_id = $3",
            [name.trim(), id, req.user.id]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                error: "Ingredient not found"
            });
        }

        res.json({ message: "Ingredient updated" });
    } catch (error) {
        if (error.code === UNIQUE_VIOLATION) {
            return res.status(409).json({ error: "Already in your pantry" });
        }
        console.error(error);
        res.status(500).json({ error: "Failed to update ingredient" });
    }
});

// DELETE - Remove ingredient
app.delete("/api/ingredients/:id", requireUser, async (req, res) => {
    try {
        const { id } = req.params;

        if (parseId(id) === null) {
            return res.status(404).json({
                error: "Ingredient not found"
            });
        }

        const result = await db.query(
            "DELETE FROM ingredients WHERE id = $1 AND user_id = $2",
            [id, req.user.id]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                error: "Ingredient not found"
            });
        }

        res.json({ message: "Ingredient deleted" });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to delete ingredient" });
    }
});

// CLEAR - Remove every ingredient from the caller's pantry
app.delete("/api/ingredients", requireUser, async (req, res) => {
    try {
        const result = await db.query(
            "DELETE FROM ingredients WHERE user_id = $1",
            [req.user.id]
        );
        res.json({ deleted: result.rowCount });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to clear pantry" });
    }
});

// ---------------------------------------------------------------------------
// Recipes
// ---------------------------------------------------------------------------

const MAX_INT = 2147483647;

// Path ids must be positive integers that fit in a Postgres integer;
// anything else is treated as "not found".
function parseId(value) {
    if (!/^\d+$/.test(value)) return null;
    const id = Number(value);
    return id >= 1 && id <= MAX_INT ? id : null;
}

// Optional integer query parameter. Returns { value } or { error }.
function parseIntParam(raw, name, { def, min, max }) {
    if (raw === undefined || raw === "") return { value: def };
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
        return { error: `${name} must be an integer between ${min} and ${max}` };
    }
    const value = Number(raw);
    if (value < min || value > max) {
        return { error: `${name} must be an integer between ${min} and ${max}` };
    }
    return { value };
}

const MAX_IDS = 100;

// ids query parameter: up to MAX_IDS recipe ids, deduped, order kept.
function parseIdList(raw) {
    const values = listParam(raw);
    if (values.length === 0) return { error: "ids must list at least one recipe id" };
    const ids = [];
    for (const value of values) {
        const id = parseId(value);
        if (id === null) return { error: "ids must be positive integers" };
        if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length > MAX_IDS) return { error: `At most ${MAX_IDS} ids` };
    return { value: ids };
}

function optionalText(raw) {
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

// Repeatable or comma-separated query parameter (`a=1&a=2` or `a=1,2`) as a
// list of trimmed, non-empty strings.
function listParam(raw) {
    if (raw === undefined) return [];
    const values = Array.isArray(raw) ? raw : [raw];
    return values
        .filter(value => typeof value === "string")
        .flatMap(value => value.split(","))
        .map(value => value.trim())
        .filter(Boolean);
}

// Trims, drops blanks and dedupes case-insensitively (first spelling wins).
// Returns { names } or { error }.
function normalizePantry(names) {
    const seen = new Set();
    const result = [];
    for (const raw of names) {
        const name = raw.trim();
        if (!name) continue;
        if (name.length > MAX_NAME_LENGTH) {
            return { error: `Pantry items must be at most ${MAX_NAME_LENGTH} characters` };
        }
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(name);
    }
    if (result.length > MAX_PANTRY_ITEMS) {
        return { error: `At most ${MAX_PANTRY_ITEMS} pantry items` };
    }
    return { names: result };
}

// For guests (no token), read the pantry from ?pantry=...; signed-in users'
// pantries come from the database and the parameter is ignored.
function guestPantry(req, res, next) {
    if (req.user) return next();
    const pantry = normalizePantry(listParam(req.query.pantry));
    if (pantry.error) return res.status(400).json({ error: pantry.error });
    req.guestPantry = pantry.names;
    next();
}

const catalogueAuth = [optionalUser, guestPantry];

// The caller's user id for SQL parameters; null for guests (is_saved = false).
const userIdOf = req => (req.user ? req.user.id : null);

async function loadPantryMatcher(req) {
    if (!req.user) return buildPantryMatcher(req.guestPantry || []);
    const { rows } = await db.query("SELECT name FROM ingredients WHERE user_id = $1", [req.user.id]);
    return buildPantryMatcher(rows.map(row => row.name));
}

// Columns needed for a RecipeSummary (no instructions/steps). userParam is the
// query placeholder ("$1", "$5", ...) holding the caller's user id (or null).
function summaryColumns(userParam) {
    return `
    r.id, r.name, r.category, r.area, r.image_url,
    EXISTS (SELECT 1 FROM saved_recipes s
            WHERE s.recipe_id = r.id AND s.user_id = ${userParam}) AS is_saved`;
}

// recipeRows: rows selected with summaryColumns(), in the desired order.
// allRecipes: load every recipe_ingredients row instead of filtering by id.
async function toSummaries(recipeRows, req, { allRecipes = false } = {}) {
    if (recipeRows.length === 0) return [];

    const ingredientQuery = allRecipes
        ? db.query(
            "SELECT recipe_id, ingredient_name FROM recipe_ingredients ORDER BY recipe_id, position"
        )
        : db.query(
            `SELECT recipe_id, ingredient_name FROM recipe_ingredients
             WHERE recipe_id = ANY($1::int[])
             ORDER BY recipe_id, position`,
            [recipeRows.map(row => row.id)]
        );

    const [inPantry, { rows: ingredientRows }] = await Promise.all([
        loadPantryMatcher(req),
        ingredientQuery
    ]);

    const byRecipe = new Map();
    for (const row of ingredientRows) {
        if (!byRecipe.has(row.recipe_id)) byRecipe.set(row.recipe_id, []);
        byRecipe.get(row.recipe_id).push(row.ingredient_name);
    }

    return recipeRows.map(row => {
        const match = summarizeMatch(byRecipe.get(row.id) || [], inPantry);
        return {
            id: row.id,
            name: row.name,
            category: row.category,
            area: row.area,
            image_url: row.image_url,
            total_ingredients: match.total_ingredients,
            available_count: match.available_count,
            missing_ingredients: match.missing_ingredients,
            match_percentage: match.match_percentage,
            is_saved: Boolean(row.is_saved)
        };
    });
}

// RECOMMEND - Recipes that use at least one pantry ingredient, best match first
app.get("/api/recommendations", catalogueAuth, async (req, res) => {
    const limit = parseIntParam(req.query.limit, "limit", { def: 50, min: 1, max: 100 });
    if (limit.error) return res.status(400).json({ error: limit.error });

    try {
        const { rows } = await db.query(
            `SELECT ${summaryColumns("$1")} FROM recipes r`,
            [userIdOf(req)]
        );
        const summaries = await toSummaries(rows, req, { allRecipes: true });

        const recommendations = summaries
            .filter(recipe => recipe.match_percentage > 0)
            .sort((a, b) =>
                b.match_percentage - a.match_percentage ||
                a.missing_ingredients.length - b.missing_ingredients.length ||
                a.name.localeCompare(b.name)
            )
            .slice(0, limit.value);

        res.json(recommendations);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to recommend recipes" });
    }
});

// BROWSE - Paginated recipe list with optional search and category filter
app.get("/api/recipes", catalogueAuth, async (req, res) => {
    const limit = parseIntParam(req.query.limit, "limit", { def: 30, min: 1, max: 100 });
    if (limit.error) return res.status(400).json({ error: limit.error });
    const offset = parseIntParam(req.query.offset, "offset", { def: 0, min: 0, max: MAX_INT });
    if (offset.error) return res.status(400).json({ error: offset.error });

    // ?ids=3&ids=17 (or ids=3,17): exactly those recipes, in the order given,
    // unknown ids skipped. search/category/limit/offset are ignored.
    if (req.query.ids !== undefined) {
        const ids = parseIdList(req.query.ids);
        if (ids.error) return res.status(400).json({ error: ids.error });
        try {
            const { rows } = await db.query(
                `SELECT ${summaryColumns("$2")} FROM recipes r
                 WHERE r.id = ANY($1::int[])
                 ORDER BY array_position($1::int[], r.id)`,
                [ids.value, userIdOf(req)]
            );
            const items = await toSummaries(rows, req);
            return res.json({ items, total: items.length });
        } catch (error) {
            console.error(error);
            return res.status(500).json({ error: "Failed to retrieve recipes" });
        }
    }

    const search = optionalText(req.query.search);
    const category = optionalText(req.query.category);

    // Escape LIKE wildcards so the search term is matched literally.
    const pattern = search ? `%${search.replace(/[\\%_]/g, "\\$&")}%` : null;

    const where = `
        WHERE ($1::text IS NULL
               OR r.name ILIKE $1
               OR EXISTS (SELECT 1 FROM recipe_ingredients ri
                          WHERE ri.recipe_id = r.id AND ri.ingredient_name ILIKE $1))
          AND ($2::text IS NULL OR lower(r.category) = lower($2))`;

    try {
        const [{ rows: countRows }, { rows }] = await Promise.all([
            db.query(`SELECT count(*)::int AS total FROM recipes r ${where}`, [pattern, category]),
            db.query(
                `SELECT ${summaryColumns("$5")} FROM recipes r ${where}
                 ORDER BY r.name, r.id
                 LIMIT $3 OFFSET $4`,
                [pattern, category, limit.value, offset.value, userIdOf(req)]
            )
        ]);

        res.json({
            items: await toSummaries(rows, req),
            total: countRows[0].total
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to retrieve recipes" });
    }
});

// CATEGORIES - Distinct recipe categories
app.get("/api/categories", optionalUser, async (req, res) => {
    try {
        const { rows } = await db.query(
            `SELECT DISTINCT category FROM recipes
             WHERE category IS NOT NULL AND category <> ''
             ORDER BY category`
        );
        res.json(rows.map(row => row.category));
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to retrieve categories" });
    }
});

// DETAIL - One recipe with steps and ingredient availability
app.get("/api/recipes/:id", catalogueAuth, async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(404).json({ error: "Recipe not found" });

    try {
        const [{ rows }, { rows: ingredientRows }, inPantry] = await Promise.all([
            db.query(
                `SELECT r.id, r.name, r.category, r.area, r.tags, r.image_url,
                        r.youtube_url, r.source_url, r.steps,
                        EXISTS (SELECT 1 FROM saved_recipes s
                                WHERE s.recipe_id = r.id AND s.user_id = $2) AS is_saved
                 FROM recipes r WHERE r.id = $1`,
                [id, userIdOf(req)]
            ),
            db.query(
                `SELECT ingredient_name, measure FROM recipe_ingredients
                 WHERE recipe_id = $1 ORDER BY position, id`,
                [id]
            ),
            loadPantryMatcher(req)
        ]);

        if (rows.length === 0) {
            return res.status(404).json({ error: "Recipe not found" });
        }
        const recipe = rows[0];
        const names = ingredientRows.map(row => row.ingredient_name);
        const match = summarizeMatch(names, inPantry);

        res.json({
            id: recipe.id,
            name: recipe.name,
            category: recipe.category,
            area: recipe.area,
            tags: recipe.tags || [],
            image_url: recipe.image_url,
            youtube_url: recipe.youtube_url,
            source_url: recipe.source_url,
            steps: Array.isArray(recipe.steps) ? recipe.steps : [],
            ingredients: ingredientRows.map(row => ({
                name: row.ingredient_name,
                measure: row.measure || "",
                in_pantry: inPantry(row.ingredient_name),
                staple: isStaple(row.ingredient_name)
            })),
            total_ingredients: match.total_ingredients,
            available_count: match.available_count,
            missing_ingredients: match.missing_ingredients,
            match_percentage: match.match_percentage,
            is_saved: Boolean(recipe.is_saved)
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to retrieve recipe" });
    }
});

// ---------------------------------------------------------------------------
// Saved recipes (per user)
// ---------------------------------------------------------------------------

app.get("/api/saved", requireUser, async (req, res) => {
    try {
        const { rows } = await db.query(
            `SELECT ${summaryColumns("$1")}
             FROM saved_recipes sr
             JOIN recipes r ON r.id = sr.recipe_id
             WHERE sr.user_id = $1
             ORDER BY sr.saved_at DESC, r.id DESC`,
            [req.user.id]
        );
        res.json(await toSummaries(rows, req));
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to retrieve saved recipes" });
    }
});

app.put("/api/saved/:recipeId", requireUser, async (req, res) => {
    const id = parseId(req.params.recipeId);
    if (id === null) return res.status(404).json({ error: "Recipe not found" });

    try {
        const { rows } = await db.query(
            `WITH recipe AS (SELECT id FROM recipes WHERE id = $1),
                  inserted AS (
                      INSERT INTO saved_recipes (user_id, recipe_id)
                      SELECT $2, id FROM recipe
                      ON CONFLICT (user_id, recipe_id) DO NOTHING
                  )
             SELECT EXISTS (SELECT 1 FROM recipe) AS found`,
            [id, req.user.id]
        );

        if (!rows[0].found) {
            return res.status(404).json({ error: "Recipe not found" });
        }
        res.json({ saved: true });
    } catch (error) {
        if (isMissingUser(error)) {
            return res.status(401).json({ error: "Sign in required" });
        }
        console.error(error);
        res.status(500).json({ error: "Failed to save recipe" });
    }
});

app.delete("/api/saved/:recipeId", requireUser, async (req, res) => {
    const id = parseId(req.params.recipeId);
    if (id === null) return res.status(404).json({ error: "Recipe not found" });

    try {
        await db.query(
            "DELETE FROM saved_recipes WHERE user_id = $1 AND recipe_id = $2",
            [req.user.id, id]
        );
        res.json({ saved: false });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to unsave recipe" });
    }
});

// ---------------------------------------------------------------------------
// Guest data import
// ---------------------------------------------------------------------------

const MAX_IMPORT_SAVED = 1000;

// IMPORT - Merge a guest's on-device pantry and saved recipe ids into the
// signed-in account. Duplicates (case-insensitive names, already-saved ids)
// and unknown recipe ids are skipped. One transaction.
app.post("/api/import", requireUser, async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : null;
    if (!body) return res.status(400).json({ error: "Body must be {pantry: string[], saved: number[]}" });

    const rawPantry = body.pantry === undefined ? [] : body.pantry;
    const rawSaved = body.saved === undefined ? [] : body.saved;

    if (!Array.isArray(rawPantry) || !rawPantry.every(name => typeof name === "string")) {
        return res.status(400).json({ error: "pantry must be an array of strings" });
    }
    const pantry = normalizePantry(rawPantry);
    if (pantry.error) return res.status(400).json({ error: pantry.error });

    if (!Array.isArray(rawSaved) ||
        !rawSaved.every(id => Number.isInteger(id) && id >= 1 && id <= MAX_INT)) {
        return res.status(400).json({ error: "saved must be an array of recipe ids" });
    }
    const saved = [...new Set(rawSaved)];
    if (saved.length > MAX_IMPORT_SAVED) {
        return res.status(400).json({ error: `At most ${MAX_IMPORT_SAVED} saved recipes` });
    }

    let client;
    try {
        client = await db.connect();
        await client.query("BEGIN");
        const pantryResult = await client.query(
            `INSERT INTO ingredients (user_id, name)
             SELECT $1, p.name FROM unnest($2::text[]) WITH ORDINALITY AS p(name, ord)
             ORDER BY p.ord
             ON CONFLICT DO NOTHING`,
            [req.user.id, pantry.names]
        );
        const savedResult = await client.query(
            `INSERT INTO saved_recipes (user_id, recipe_id)
             SELECT $1, r.id FROM recipes r WHERE r.id = ANY($2::int[])
             ON CONFLICT DO NOTHING`,
            [req.user.id, saved]
        );
        await client.query("COMMIT");
        res.json({ pantry_added: pantryResult.rowCount, saved_added: savedResult.rowCount });
    } catch (error) {
        if (client) await client.query("ROLLBACK").catch(() => {});
        if (isMissingUser(error)) {
            return res.status(401).json({ error: "Sign in required" });
        }
        console.error(error);
        res.status(500).json({ error: "Failed to import guest data" });
    } finally {
        if (client) client.release();
    }
});

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

// DELETE ACCOUNT - Removes the caller's pantry, saved recipes and Supabase
// auth user (App Store account deletion). All or nothing.
app.delete("/api/account", requireUser, async (req, res) => {
    let client;
    try {
        client = await db.connect();
        await client.query("BEGIN");
        await client.query("DELETE FROM ingredients WHERE user_id = $1", [req.user.id]);
        await client.query("DELETE FROM saved_recipes WHERE user_id = $1", [req.user.id]);
        await client.query("DELETE FROM auth.users WHERE id = $1", [req.user.id]);
        await client.query("COMMIT");
        res.json({ deleted: true });
    } catch (error) {
        if (client) await client.query("ROLLBACK").catch(() => {});
        console.error(error);
        if (error.code === "42501" || error.code === "3F000" || error.code === "42P01") {
            // insufficient_privilege / auth schema or table missing
            return res.status(500).json({
                error: "Account deletion is not available: the server's database role cannot delete Supabase auth users"
            });
        }
        res.status(500).json({ error: "Failed to delete account" });
    } finally {
        if (client) client.release();
    }
});

// Unknown /api routes and malformed JSON bodies return JSON errors too.
app.use("/api", (req, res) => {
    res.status(404).json({ error: "Not found" });
});

app.use((err, req, res, next) => {
    if (err.type === "entity.parse.failed") {
        return res.status(400).json({ error: "Invalid JSON body" });
    }
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
});

// Start local server
if (!process.env.VERCEL) {
    const PORT = process.env.PORT || 3001;

    app.listen(PORT, () => {
        console.log(`Server running on http://localhost:${PORT}`);
    });
}

// Export app for Vercel
module.exports = app;
