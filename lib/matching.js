// Pantry <-> recipe ingredient matching, shared by every endpoint.
//
// Rule: a recipe ingredient is "in the pantry" when EVERY word of some pantry
// item appears in the ingredient name, comparing lowercase, singularized words.
//   pantry "Chicken" -> matches "Chicken Breast", "Chicken Thighs"
//   pantry "Egg"     -> matches "Eggs", "Egg Yolks"   (but not "Eggplant")
//   pantry "Garlic"  -> matches "Garlic Clove"
//   pantry "Tomato"  -> matches "Tomatoes", "Cherry Tomatoes"
//
// Exclusion: if the ingredient contains a "derived product" word (vinegar,
// stock, powder, oil, ...) that the pantry item itself does not contain, it
// does NOT match. So pantry "Rice" does not match "Rice Vinegar" or
// "Rice Noodles", and "Chicken" does not match "Chicken Stock" -- but a pantry
// item called "Rice Vinegar" matches "Rice Vinegar". Words are compared after
// singularizing, so the list holds singular forms ("noodle", "plant").
// Known accepted false positives: "Sweet Potatoes" for "Potato", "Egg Wash"
// for "Egg".
//
// Staples (water, salt, pepper, black pepper) are always listed with
// staple: true, but are left out of the counts, the match percentage and the
// missing list.

const STAPLES = new Set(["water", "salt", "pepper", "black pepper"]);

const DERIVED_WORDS = new Set([
    "vinegar", "stock", "broth", "wine", "paper", "noodle", "flour",
    "powder", "oil", "extract", "essence", "cube", "granule", "sauce",
    "paste", "salt", "seasoning", "syrup", "liqueur", "bouillon", "starch",
    "puree", "purée", "ketchup", "chocolate", "plant", "wrapper", "krispy",
    // plant milks: pantry "Milk" should not match "Coconut Milk"
    "coconut", "almond", "soya", "soy", "oat"
]);

function singularize(word) {
    if (word.length <= 3) return word;
    if (word.endsWith("ies")) return word.slice(0, -3) + "y";          // berries -> berry
    if (word.endsWith("oes")) return word.slice(0, -2);                // tomatoes -> tomato
    if (/(ch|sh|x|ss)es$/.test(word)) return word.slice(0, -2);        // peaches -> peach
    if (word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1); // eggs -> egg
    return word;
}

function tokenize(name) {
    return String(name || "")
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)
        .map(singularize);
}

function isStaple(name) {
    const normalized = String(name || "").toLowerCase().replace(/\s+/g, " ").trim();
    return STAPLES.has(normalized);
}

// Returns a function (ingredientName) => boolean for the given pantry names.
function buildPantryMatcher(pantryNames) {
    const terms = pantryNames
        .map(tokenize)
        .filter(tokens => tokens.length > 0)
        .map(tokens => new Set(tokens));

    return function inPantry(ingredientName) {
        const words = new Set(tokenize(ingredientName));
        if (words.size === 0) return false;

        return terms.some(term => {
            for (const w of term) {
                if (!words.has(w)) return false;
            }
            for (const w of words) {
                if (DERIVED_WORDS.has(w) && !term.has(w)) return false;
            }
            return true;
        });
    };
}

// ingredientNames: string[] for one recipe (in display order).
// Returns the match fields shared by RecipeSummary and recipe detail.
// MealDB sometimes lists the same ingredient twice (e.g. "Vegetable Oil" for
// two components); duplicates are counted once.
function summarizeMatch(ingredientNames, inPantry) {
    let available = 0;
    const missing = [];
    const seen = new Set();

    for (const name of ingredientNames) {
        if (isStaple(name)) continue;
        const key = String(name).toLowerCase().replace(/\s+/g, " ").trim();
        if (seen.has(key)) continue;
        seen.add(key);
        if (inPantry(name)) available += 1;
        else missing.push(name);
    }

    const total = seen.size;
    return {
        total_ingredients: total,
        available_count: available,
        missing_ingredients: missing,
        match_percentage: total === 0 ? 0 : Math.round((available / total) * 100)
    };
}

module.exports = {
    STAPLES,
    isStaple,
    singularize,
    tokenize,
    buildPantryMatcher,
    summarizeMatch
};
