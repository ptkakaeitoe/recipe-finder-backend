
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const db = require("./db");
const { buildPantryMatcher, summarizeMatch, isStaple } = require("./lib/matching");

const app = express();

app.use(cors());
app.use(express.json());

// API key protection
app.use("/api", (req, res, next) => {
    const apiKey = req.headers["x-api-key"];

    if (!process.env.API_KEY || apiKey !== process.env.API_KEY) {
        return res.status(401).json({
            error: "Unauthorized access"
        });
    }

    next();
});

// Test server
app.get("/", (req, res) => {
    res.send("Recipe Finder Backend is running!");
});

// ---------------------------------------------------------------------------
// Pantry ingredients
// ---------------------------------------------------------------------------

// READ - Display all ingredients
app.get("/api/ingredients", async (req, res) => {
    try {
        const { rows } = await db.query(
            "SELECT * FROM ingredients ORDER BY id"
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
app.post("/api/ingredients", async (req, res) => {
    try {
        const { name } = req.body;

        if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
            return res.status(400).json({
                error: "Enter a valid ingredient name"
            });
        }

        const { rows } = await db.query(
            "INSERT INTO ingredients (name) VALUES ($1) RETURNING id, name",
            [name.trim()]
        );

        res.status(201).json(rows[0]);
    } catch (error) {
        res.status(500).json({ error: "Failed to add ingredient" });
    }
});

// UPDATE - Edit ingredient
app.put("/api/ingredients/:id", async (req, res) => {
    try {
        const { id } = req.params;

        if (!/^\d+$/.test(id)) {
            return res.status(404).json({
                error: "Ingredient not found"
            });
        }
        const { name } = req.body;

        if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
            return res.status(400).json({
                error: "Enter a valid ingredient name"
            });
        }

        const result = await db.query(
            "UPDATE ingredients SET name = $1 WHERE id = $2",
            [name.trim(), id]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                error: "Ingredient not found"
            });
        }

        res.json({ message: "Ingredient updated" });
    } catch (error) {
        res.status(500).json({ error: "Failed to update ingredient" });
    }
});

// DELETE - Remove ingredient
app.delete("/api/ingredients/:id", async (req, res) => {
    try {
        const { id } = req.params;

        if (!/^\d+$/.test(id)) {
            return res.status(404).json({
                error: "Ingredient not found"
            });
        }

        const result = await db.query(
            "DELETE FROM ingredients WHERE id = $1",
            [id]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                error: "Ingredient not found"
            });
        }

        res.json({ message: "Ingredient deleted" });
    } catch (error) {
        res.status(500).json({ error: "Failed to delete ingredient" });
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

function optionalText(raw) {
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

async function loadPantryMatcher() {
    const { rows } = await db.query("SELECT name FROM ingredients");
    return buildPantryMatcher(rows.map(row => row.name));
}

// Columns needed for a RecipeSummary (no instructions/steps).
const SUMMARY_COLUMNS = `
    r.id, r.name, r.category, r.area, r.image_url,
    EXISTS (SELECT 1 FROM saved_recipes s WHERE s.recipe_id = r.id) AS is_saved`;

// recipeRows: rows selected with SUMMARY_COLUMNS, in the desired order.
// allRecipes: load every recipe_ingredients row instead of filtering by id.
async function toSummaries(recipeRows, { allRecipes = false } = {}) {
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
        loadPantryMatcher(),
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
app.get("/api/recommendations", async (req, res) => {
    const limit = parseIntParam(req.query.limit, "limit", { def: 50, min: 1, max: 100 });
    if (limit.error) return res.status(400).json({ error: limit.error });

    try {
        const { rows } = await db.query(`SELECT ${SUMMARY_COLUMNS} FROM recipes r`);
        const summaries = await toSummaries(rows, { allRecipes: true });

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
app.get("/api/recipes", async (req, res) => {
    const limit = parseIntParam(req.query.limit, "limit", { def: 30, min: 1, max: 100 });
    if (limit.error) return res.status(400).json({ error: limit.error });
    const offset = parseIntParam(req.query.offset, "offset", { def: 0, min: 0, max: MAX_INT });
    if (offset.error) return res.status(400).json({ error: offset.error });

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
                `SELECT ${SUMMARY_COLUMNS} FROM recipes r ${where}
                 ORDER BY r.name, r.id
                 LIMIT $3 OFFSET $4`,
                [pattern, category, limit.value, offset.value]
            )
        ]);

        res.json({
            items: await toSummaries(rows),
            total: countRows[0].total
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to retrieve recipes" });
    }
});

// CATEGORIES - Distinct recipe categories
app.get("/api/categories", async (req, res) => {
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
app.get("/api/recipes/:id", async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(404).json({ error: "Recipe not found" });

    try {
        const [{ rows }, { rows: ingredientRows }, inPantry] = await Promise.all([
            db.query(
                `SELECT r.id, r.name, r.category, r.area, r.tags, r.image_url,
                        r.youtube_url, r.source_url, r.steps,
                        EXISTS (SELECT 1 FROM saved_recipes s WHERE s.recipe_id = r.id) AS is_saved
                 FROM recipes r WHERE r.id = $1`,
                [id]
            ),
            db.query(
                `SELECT ingredient_name, measure FROM recipe_ingredients
                 WHERE recipe_id = $1 ORDER BY position, id`,
                [id]
            ),
            loadPantryMatcher()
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
// Saved recipes
// ---------------------------------------------------------------------------

app.get("/api/saved", async (req, res) => {
    try {
        const { rows } = await db.query(
            `SELECT ${SUMMARY_COLUMNS}
             FROM saved_recipes sr
             JOIN recipes r ON r.id = sr.recipe_id
             ORDER BY sr.saved_at DESC, r.id DESC`
        );
        res.json(await toSummaries(rows));
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to retrieve saved recipes" });
    }
});

app.put("/api/saved/:recipeId", async (req, res) => {
    const id = parseId(req.params.recipeId);
    if (id === null) return res.status(404).json({ error: "Recipe not found" });

    try {
        const { rows } = await db.query(
            `WITH recipe AS (SELECT id FROM recipes WHERE id = $1),
                  inserted AS (
                      INSERT INTO saved_recipes (recipe_id)
                      SELECT id FROM recipe
                      ON CONFLICT (recipe_id) DO NOTHING
                  )
             SELECT EXISTS (SELECT 1 FROM recipe) AS found`,
            [id]
        );

        if (!rows[0].found) {
            return res.status(404).json({ error: "Recipe not found" });
        }
        res.json({ saved: true });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to save recipe" });
    }
});

app.delete("/api/saved/:recipeId", async (req, res) => {
    const id = parseId(req.params.recipeId);
    if (id === null) return res.status(404).json({ error: "Recipe not found" });

    try {
        await db.query("DELETE FROM saved_recipes WHERE recipe_id = $1", [id]);
        res.json({ saved: false });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Failed to unsave recipe" });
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
