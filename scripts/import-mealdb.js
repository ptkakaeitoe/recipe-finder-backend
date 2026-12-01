#!/usr/bin/env node
// Imports every recipe from TheMealDB (https://www.themealdb.com) into Postgres.
//
//   npm run import-recipes             # fetch + upsert into DATABASE_URL
//   npm run import-recipes -- --dry-run  # fetch + parse only, no database
//
// Uses TheMealDB's free test key "1" (development/education use only).
// Re-running is safe: recipes are upserted by external_id (idMeal) and each
// recipe's ingredient list is replaced.

require("dotenv").config();

const { parseSteps } = require("../lib/steps");

const API_BASE = process.env.MEALDB_API_BASE || "https://www.themealdb.com/api/json/v1/1";
const LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789".split("");
const DELAY_MS = 300;
const MAX_ATTEMPTS = 4;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchJson(url) {
    let lastError;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            const res = await fetch(url, { headers: { Accept: "application/json" } });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const text = await res.text();
            return text.trim() ? JSON.parse(text) : { meals: null };
        } catch (error) {
            lastError = error;
            if (attempt < MAX_ATTEMPTS) {
                const wait = 1000 * 2 ** (attempt - 1);
                console.warn(`  ${url} failed (${error.message}); retrying in ${wait} ms`);
                await sleep(wait);
            }
        }
    }
    throw new Error(`Giving up on ${url}: ${lastError.message}`);
}

const clean = value => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const orNull = value => clean(value) || null;

function parseMeal(meal) {
    const ingredients = [];
    for (let i = 1; i <= 20; i++) {
        const name = clean(meal[`strIngredient${i}`]);
        if (!name) continue;
        ingredients.push({
            position: ingredients.length + 1,
            name,
            measure: clean(meal[`strMeasure${i}`])
        });
    }

    const tags = clean(meal.strTags)
        .split(",")
        .map(tag => tag.trim())
        .filter(Boolean);

    return {
        external_id: String(meal.idMeal),
        name: clean(meal.strMeal),
        category: orNull(meal.strCategory),
        area: orNull(meal.strArea),
        instructions: typeof meal.strInstructions === "string" ? meal.strInstructions.trim() : null,
        steps: parseSteps(meal.strInstructions),
        tags: [...new Set(tags)],
        image_url: orNull(meal.strMealThumb),
        youtube_url: orNull(meal.strYoutube),
        source_url: orNull(meal.strSource),
        ingredients
    };
}

async function fetchAllMeals() {
    const byId = new Map();
    for (const letter of LETTERS) {
        const data = await fetchJson(`${API_BASE}/search.php?f=${letter}`);
        const meals = Array.isArray(data.meals) ? data.meals : [];
        for (const meal of meals) {
            if (meal && meal.idMeal && clean(meal.strMeal)) byId.set(String(meal.idMeal), meal);
        }
        console.log(`  ${letter}: ${meals.length} meals (total ${byId.size})`);
        await sleep(DELAY_MS);
    }
    return [...byId.values()].map(parseMeal);
}

async function saveRecipes(recipes) {
    const db = require("../db");
    const client = await db.connect();
    try {
        await client.query("BEGIN");
        for (const r of recipes) {
            const { rows } = await client.query(
                `INSERT INTO recipes
                    (external_id, name, category, area, instructions, steps, tags,
                     image_url, youtube_url, source_url)
                 VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::text[], $8, $9, $10)
                 ON CONFLICT (external_id) DO UPDATE SET
                    name = EXCLUDED.name,
                    category = EXCLUDED.category,
                    area = EXCLUDED.area,
                    instructions = EXCLUDED.instructions,
                    steps = EXCLUDED.steps,
                    tags = EXCLUDED.tags,
                    image_url = EXCLUDED.image_url,
                    youtube_url = EXCLUDED.youtube_url,
                    source_url = EXCLUDED.source_url
                 RETURNING id`,
                [
                    r.external_id, r.name, r.category, r.area, r.instructions,
                    JSON.stringify(r.steps), r.tags, r.image_url, r.youtube_url, r.source_url
                ]
            );
            const recipeId = rows[0].id;

            await client.query("DELETE FROM recipe_ingredients WHERE recipe_id = $1", [recipeId]);
            if (r.ingredients.length > 0) {
                await client.query(
                    `INSERT INTO recipe_ingredients (recipe_id, position, ingredient_name, measure)
                     SELECT $1::int, * FROM unnest($2::int[], $3::text[], $4::text[])`,
                    [
                        recipeId,
                        r.ingredients.map(i => i.position),
                        r.ingredients.map(i => i.name),
                        r.ingredients.map(i => i.measure)
                    ]
                );
            }
        }
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
    } finally {
        client.release();
        await db.end();
    }
}

async function main() {
    const dryRun = process.argv.includes("--dry-run");

    console.log(`Fetching meals from ${API_BASE} ...`);
    const recipes = await fetchAllMeals();
    const ingredientCount = recipes.reduce((sum, r) => sum + r.ingredients.length, 0);
    const distinctIngredients = new Set(
        recipes.flatMap(r => r.ingredients.map(i => i.name.toLowerCase()))
    ).size;

    console.log(`\nMeals: ${recipes.length}`);
    console.log(`Recipe ingredient rows: ${ingredientCount} (${distinctIngredients} distinct names)`);

    if (dryRun) {
        const noSteps = recipes.filter(r => r.steps.length === 0).length;
        const oneStep = recipes.filter(r => r.steps.length === 1).length;
        console.log(`Recipes with 0 steps: ${noSteps}, with 1 step: ${oneStep}`);
        const sample = recipes.find(r => /step\s*1/i.test(r.instructions || "")) || recipes[0];
        if (sample) {
            const { instructions, ...rest } = sample;
            console.log("\nSample parsed recipe:");
            console.log(JSON.stringify(rest, null, 2));
        }
        console.log("\nDry run: nothing written to the database.");
        return;
    }

    console.log("Writing to the database ...");
    await saveRecipes(recipes);
    console.log(`Imported ${recipes.length} recipes.`);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
