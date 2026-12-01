
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const db = require("./db");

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

// READ - Display all ingredients
// READ - Display all ingredients
app.get("/api/ingredients", async (req, res) => {
    try {
        const [rows] = await db.query(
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

        const [result] = await db.query(
            "INSERT INTO ingredients (name) VALUES (?)",
            [name.trim()]
        );

        res.status(201).json({
            id: result.insertId,
            name: name.trim()
        });
    } catch (error) {
        res.status(500).json({ error: "Failed to add ingredient" });
    }
});

// UPDATE - Edit ingredient
app.put("/api/ingredients/:id", async (req, res) => {
    try {
        const { id } = req.params;
        const { name } = req.body;

        if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
            return res.status(400).json({
                error: "Enter a valid ingredient name"
            });
        }

        const [result] = await db.query(
            "UPDATE ingredients SET name = ? WHERE id = ?",
            [name.trim(), id]
        );

        if (result.affectedRows === 0) {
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

        const [result] = await db.query(
            "DELETE FROM ingredients WHERE id = ?",
            [id]
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({
                error: "Ingredient not found"
            });
        }

        res.json({ message: "Ingredient deleted" });
    } catch (error) {
        res.status(500).json({ error: "Failed to delete ingredient" });
    }
});

// RECOMMEND - Find recipes based on pantry ingredients
app.get("/api/recommendations", async (req, res) => {
    try {
        // Get pantry ingredients
        const [pantry] = await db.query(
            "SELECT name FROM ingredients"
        );

        const pantryNames = pantry.map(
            item => item.name.trim().toLowerCase()
        );

        // Get all recipes
        const [recipes] = await db.query(
            "SELECT * FROM recipes"
        );

        // Get all required ingredients
        const [recipeIngredients] = await db.query(
            "SELECT * FROM recipe_ingredients"
        );

        const recommendations = recipes.map(recipe => {

            // Find ingredients required by this recipe
            const required = recipeIngredients
                .filter(item => item.recipe_id === recipe.id)
                .map(item => item.ingredient_name);

            // Find available ingredients
            const available = required.filter(name =>
                pantryNames.includes(name.trim().toLowerCase())
            );

            // Find missing ingredients
            const missing = required.filter(name =>
                !pantryNames.includes(name.trim().toLowerCase())
            );

            // Calculate matching percentage
            const match = required.length === 0
                ? 0
                : Math.round(
                    (available.length / required.length) * 100
                );

            return {
                id: recipe.id,
                name: recipe.name,
                instructions: recipe.instructions,
                cooking_time: recipe.cooking_time,
                required_ingredients: required,
                available_ingredients: available,
                missing_ingredients: missing,
                match_percentage: match
            };
        });

        // Sort highest match first
        recommendations.sort(
            (a, b) => b.match_percentage - a.match_percentage
        );

        res.json(recommendations);

    } catch (error) {
        console.error(error);

        res.status(500).json({
            error: "Failed to recommend recipes"
        });
    }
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
