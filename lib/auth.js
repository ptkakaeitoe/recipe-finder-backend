// Supabase Auth: verifies the `Authorization: Bearer <access token>` header.
//
// Signed-in users (Supabase Auth, email + password) send the session's access
// token on every /api request. Guests have no account and send no token; they
// can only use the catalogue endpoints (see optionalUser). The
// token is a JWT signed with the project's asymmetric key (ES256); the public
// keys are published at <SUPABASE_URL>/auth/v1/.well-known/jwks.json and are
// fetched and cached by jose, so verification needs no network round trip per
// request. If Supabase anonymous users are ever enabled, they verify
// too (role "authenticated", is_anonymous: true).

const DEFAULT_SUPABASE_URL = "https://fkrheihmbkpnxybtyhcm.supabase.co";

const supabaseUrl = (process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/+$/, "");
const issuer = `${supabaseUrl}/auth/v1`;
const jwksUrl = process.env.SUPABASE_JWKS_URL || `${issuer}/.well-known/jwks.json`;

// jose is ESM-only; a dynamic import works from CommonJS on every Node version.
let verifierPromise;
function getVerifier() {
    if (!verifierPromise) {
        verifierPromise = import("jose")
            .then(({ createRemoteJWKSet, jwtVerify }) => {
                const jwks = createRemoteJWKSet(new URL(jwksUrl));
                return token => jwtVerify(token, jwks, {
                    issuer,
                    audience: "authenticated",
                    algorithms: ["ES256", "RS256", "EdDSA"]
                });
            })
            .catch(error => {
                verifierPromise = undefined;
                throw error;
            });
    }
    return verifierPromise;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Verifies the request's bearer token. Returns:
//   { user: { id, isAnonymous } }  valid token
//   { user: null }                 no Authorization header (guest)
//   { status, error }              header present but unusable -> reject
async function authenticate(req) {
    const header = req.get("authorization");
    if (header === undefined || header.trim() === "") return { user: null };

    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    if (!match) return { status: 401, error: "Sign in required" };

    let payload;
    try {
        const verify = await getVerifier();
        ({ payload } = await verify(match[1]));
    } catch (error) {
        // Token problems are JOSE errors with specific codes (ERR_JWT_EXPIRED,
        // ERR_JWS_INVALID, ERR_JWKS_NO_MATCHING_KEY, ...). A failure to fetch
        // the keys (network error, timeout, bad response) is a server problem.
        const code = error && error.code;
        if (!code || code === "ERR_JWKS_TIMEOUT" || code === "ERR_JOSE_GENERIC") {
            console.error("JWKS unavailable:", error && error.message);
            return { status: 503, error: "Sign-in service unavailable, try again" };
        }
        return { status: 401, error: "Sign in required" };
    }

    if (typeof payload.sub !== "string" || !UUID.test(payload.sub)) {
        return { status: 401, error: "Sign in required" };
    }
    return { user: { id: payload.sub, isAnonymous: payload.is_anonymous === true } };
}

// Middleware: a valid token is required. Sets req.user = { id, isAnonymous }.
async function requireUser(req, res, next) {
    const result = await authenticate(req);
    if (result.status) return res.status(result.status).json({ error: result.error });
    if (!result.user) return res.status(401).json({ error: "Sign in required" });
    req.user = result.user;
    next();
}

// Middleware: token optional. No Authorization header -> req.user = null
// (guest). A present but invalid/expired token is still 401, so the app knows
// to refresh its session instead of silently becoming a guest.
async function optionalUser(req, res, next) {
    const result = await authenticate(req);
    if (result.status) return res.status(result.status).json({ error: result.error });
    req.user = result.user;
    next();
}

module.exports = { requireUser, optionalUser };
