// Turns TheMealDB's free-text strInstructions into an array of clean steps.

const STEP_HEADER_ONLY = /^(?:step\s*\d+|\d+)\s*[:.)\-–]?$/i;
const STEP_PREFIX = /^step\s*\d+\s*[:.)\-–]?\s*/i;
// "1. Do x", "2) Do y", "01.Put", "4.Remove" -- but not "1.5 kg" or "1/2 cup".
const NUMBER_PREFIX = /^\d{1,2}\s*[.)](?:\s+|(?=\p{L}))/u;
// Lines that are only a section label, e.g. "Instructions", "Method:".
const META_LINE = /^(?:instructions?|directions?|method|steps?|cooking instructions|ingredients)\s*:?$/i;
const BULLET_PREFIX = /^[\s•▢*\-–]+/;

function splitSentences(text) {
    return text
        .split(/(?<=[.!?])\s+(?=[A-Z0-9“"(])/)
        .map(s => s.trim())
        .filter(Boolean);
}

// A short line with no sentence punctuation that is Title Case or ALL CAPS,
// e.g. "Prepare the Dough", "MARINATING THE BEEF", "Cooking".
function isHeading(line) {
    if (line.length > 50 || /[.!?,;]$/.test(line)) return false;
    if (line.endsWith(":")) return true;
    const words = line.split(" ").filter(w => /\p{L}/u.test(w));
    if (words.length === 0) return false;
    if (line === line.toUpperCase()) return true;
    return words.every(w => w.length <= 3 || /^\p{Lu}/u.test(w));
}

function formatHeading(line) {
    let heading = line.replace(/\s*[:\-–]$/, "");
    if (heading === heading.toUpperCase()) {
        heading = heading.charAt(0) + heading.slice(1).toLowerCase();
    }
    return `${heading}:`;
}

// Group sentences into steps of roughly 2-3 sentences each.
function groupSentences(sentences, targetLength = 220) {
    const steps = [];
    let current = "";
    for (const sentence of sentences) {
        current = current ? `${current} ${sentence}` : sentence;
        if (current.length >= targetLength) {
            steps.push(current);
            current = "";
        }
    }
    if (current) {
        if (steps.length > 0 && current.length < 60) {
            steps[steps.length - 1] += ` ${current}`;
        } else {
            steps.push(current);
        }
    }
    return steps;
}

function parseSteps(instructions) {
    if (!instructions) return [];

    const text = String(instructions)
        .replace(/\r\n?/g, "\n")
        // Inline "STEP 2" headers (upper case only, to avoid "see step 2 above").
        .replace(/\s+(?=STEP\s*\d+\b)/g, "\n")
        .trim();

    const lines = text
        .split("\n")
        .map(line => line.replace(BULLET_PREFIX, "").replace(/\s+/g, " ").trim());

    const steps = [];
    let pendingHeading = "";

    for (let line of lines) {
        if (!line || STEP_HEADER_ONLY.test(line) || META_LINE.test(line)) continue;

        line = line.replace(STEP_PREFIX, "").replace(NUMBER_PREFIX, "").trim();
        if (!/[\p{L}\p{N}]/u.test(line)) continue;

        // Sub-headings ("Cook the filling:", "Prepare the Dough") are merged
        // into the following step. If two headings follow each other, the
        // later one wins.
        if (isHeading(line)) {
            pendingHeading = formatHeading(line);
            continue;
        }

        steps.push(pendingHeading ? `${pendingHeading} ${line}` : line);
        pendingHeading = "";
    }

    // A trailing heading ("Notes", "Serves 4") with nothing after it is dropped,
    // unless it is the only text there is.
    if (pendingHeading && steps.length === 0) steps.push(pendingHeading.replace(/:$/, ""));

    // One huge paragraph: fall back to grouping sentences.
    if (steps.length === 1 && steps[0].length > 300) {
        const sentences = splitSentences(steps[0]);
        if (sentences.length > 1) return groupSentences(sentences);
    }

    return steps;
}

module.exports = { parseSteps };
