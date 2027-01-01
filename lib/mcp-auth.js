// Permisos para que Claude, ChatGPT, Grok o Muse usen la app (OAuth 2.1 con PKCE, sobre la librería oficial de MCP).
// - El asistente se da de alta solo (/register), abre /authorize y la app muestra la página /conectar.
// - Solo tú, con tu usuario y contraseña del panel, puedes aprobarlo.
// - Se guardan únicamente resúmenes (hash) de las claves entregadas, y cada acceso se puede retirar desde el panel.
const crypto = require('crypto');
const { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } = require('@modelcontextprotocol/sdk/server/auth/router.js');
const { requireBearerAuth } = require('@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js');
const {
    InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidTargetError, InvalidTokenError,
} = require('@modelcontextprotocol/sdk/server/auth/errors.js');

const SCOPE = 'whatsapp';
const REQUEST_TTL_MS = 10 * 60 * 1000;            // tiempo para aprobar en la página
const CODE_TTL_MS = 2 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;             // la clave de uso dura 1 hora y se renueva sola
const REFRESH_TTL_MS = 60 * 86400000;             // sin usarlo 60 días, el acceso caduca
const REFRESH_GRACE_MS = 2 * 60 * 1000;           // por si la respuesta de una renovación se pierde por el camino
const LAST_USED_SAVE_MS = 10 * 60 * 1000;
const MAX_PENDING = 100;
const MAX_UNUSED_CLIENTS = 40;                    // altas que nunca se llegaron a aprobar
const MAX_GRANTS = 20;

// A dónde se puede devolver el permiso: solo a estos asistentes o a un programa de tu propio ordenador.
// Sin esto, cualquiera podría darse de alta con el nombre "Claude" y recibir el acceso en su web.
// El nombre que ves al dar permiso sale de aquí, nunca del que diga tener quien se da de alta.
const ASSISTANTS = [
    { app: 'Claude', match: ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'] },
    // ChatGPT usa una dirección propia por conector; la fija es la de los conectores antiguos
    { app: 'ChatGPT', match: ['https://chatgpt.com/connector_platform_oauth_redirect', /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/] },
    { app: 'Grok', match: ['https://grok.com/connectors-oauth-exchange-code/', 'https://grok.com/connectors-oauth-exchange-code'] },
    { app: 'Muse (Meta)', match: ['https://agent.meta.ai/api/hatch/oauth/callback'] },
];
const LOOPBACK = new Set(['localhost', '127.0.0.1']);

function isLoopback(uri) {
    try {
        const u = new URL(uri);
        return u.protocol === 'http:' && LOOPBACK.has(u.hostname) && !u.username && !u.password;
    } catch (e) {
        return false;
    }
}
// Nombre del asistente al que pertenece una dirección, o null si no está admitida
function appFor(uri) {
    const known = ASSISTANTS.find(a => a.match.some(m => (typeof m === 'string' ? m === uri : m.test(uri))));
    if (known) return known.app;
    return isLoopback(uri) ? 'Un programa de tu ordenador' : null;
}
const isAllowedRedirect = (uri) => appFor(uri) !== null;

const hash = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');

module.exports = function createMcpAuth({ store, auth, publicUrl }) {
    const issuerUrl = new URL(publicUrl);
    const mcpUrl = new URL('/mcp', issuerUrl);
    const data = () => {
        if (!store.data.mcp) store.data.mcp = {};
        if (!Array.isArray(store.data.mcp.clients)) store.data.mcp.clients = [];
        if (!Array.isArray(store.data.mcp.grants)) store.data.mcp.grants = [];
        return store.data.mcp;
    };

    const requests = new Map(); // solicitudes pendientes de aprobar en /conectar
    const codes = new Map();    // hash del código de un solo uso -> datos

    function sweep(map, max) {
        const now = Date.now();
        for (const [key, value] of map) if (value.expires <= now) map.delete(key);
        while (map.size >= max) map.delete(map.keys().next().value);
    }

    // Si el usuario que lo aprobó ya no existe, el acceso deja de valer
    function userStillValid(username) {
        if (!auth.required) return true;
        return username === auth.ADMIN_USERNAME || auth.publicUsers().some(u => u.username === username);
    }

    function checkResource(resource) {
        if (resource && String(resource).replace(/\/$/, '') !== mcpUrl.href) {
            throw new InvalidTargetError('Ese recurso no pertenece a esta app');
        }
    }

    const clientsStore = {
        getClient: (id) => data().clients.find(c => c.client_id === id),
        registerClient(info) {
            // Algunos asistentes registran varias direcciones a la vez: se guardan solo las admitidas
            const asked = (info.redirect_uris || []).slice(0, 10);
            const uris = asked.filter(isAllowedRedirect);
            if (uris.length === 0) {
                console.warn(`Asistentes: alta rechazada, dirección no admitida: ${asked.map(u => String(u).slice(0, 150)).join(', ').replace(/[\r\n]/g, ' ')}`);
                throw new InvalidClientMetadataError('redirect_uri no permitido: esta app solo se conecta con Claude, ChatGPT, Grok, Muse o programas de tu ordenador');
            }
            // Solo los campos necesarios: el alta es pública y no se guarda nada más de lo que envíen
            const saved = {
                client_id: info.client_id,
                client_id_issued_at: info.client_id_issued_at,
                redirect_uris: uris,
                client_name: String(info.client_name || '').slice(0, 80),
                token_endpoint_auth_method: info.token_endpoint_auth_method === 'none' ? 'none' : 'client_secret_post',
                grant_types: ['authorization_code', 'refresh_token'],
                response_types: ['code'],
            };
            if (info.client_secret) {
                saved.client_secret = info.client_secret;
                saved.client_secret_expires_at = info.client_secret_expires_at;
            }
            const d = data();
            const inUse = new Set(d.grants.map(g => g.clientId));
            const unused = d.clients.filter(c => !inUse.has(c.client_id));
            const drop = new Set(unused.slice(0, Math.max(0, unused.length - MAX_UNUSED_CLIENTS + 1)).map(c => c.client_id));
            d.clients = d.clients.filter(c => !drop.has(c.client_id));
            d.clients.push(saved);
            store.save();
            return saved;
        },
    };

    // Entrega claves nuevas para un acceso (la anterior de renovación deja de valer tras un breve margen)
    function issueTokens(grant) {
        const now = Date.now();
        const access = randomToken();
        const refresh = randomToken();
        grant.access = [...(grant.access || []).filter(a => a.expires > now), { hash: hash(access), expires: now + ACCESS_TTL_MS }].slice(-3);
        if (grant.refreshHash) {
            grant.previousRefreshHash = grant.refreshHash;
            grant.previousRefreshUntil = now + REFRESH_GRACE_MS;
        }
        grant.refreshHash = hash(refresh);
        grant.refreshExpires = now + REFRESH_TTL_MS;
        grant.lastUsedAt = now;
        store.save();
        return { access_token: access, token_type: 'bearer', expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: SCOPE };
    }

    function findCode(client, code) {
        const entry = codes.get(hash(code));
        if (!entry || entry.expires <= Date.now() || entry.clientId !== client.client_id) {
            throw new InvalidGrantError('El código no es válido o ha caducado');
        }
        return entry;
    }

    const provider = {
        clientsStore,

        async authorize(client, params, res) {
            checkResource(params.resource);
            // Segunda comprobación: aunque el alta ya lo filtra, nunca se devuelve el permiso a otro sitio
            if (!isAllowedRedirect(params.redirectUri)) throw new InvalidRequestError('redirect_uri no permitido');
            sweep(requests, MAX_PENDING);
            const id = randomToken();
            requests.set(id, {
                clientId: client.client_id,
                clientName: client.client_name,
                redirectUri: params.redirectUri,
                state: params.state,
                codeChallenge: params.codeChallenge,
                expires: Date.now() + REQUEST_TTL_MS,
            });
            res.redirect(`/conectar?solicitud=${id}`);
        },

        async challengeForAuthorizationCode(client, code) {
            return findCode(client, code).codeChallenge;
        },

        async exchangeAuthorizationCode(client, code, _verifier, redirectUri, resource) {
            const entry = findCode(client, code);
            codes.delete(hash(code)); // un solo uso
            if (redirectUri !== undefined && redirectUri !== entry.redirectUri) throw new InvalidGrantError('redirect_uri no coincide');
            checkResource(resource);
            if (!userStillValid(entry.user)) throw new InvalidGrantError('El usuario ya no existe');
            const grant = {
                id: crypto.randomUUID(),
                clientId: client.client_id,
                name: appFor(entry.redirectUri),
                user: entry.user,
                createdAt: Date.now(),
            };
            const d = data();
            d.grants = [...d.grants, grant].slice(-MAX_GRANTS);
            console.log(`Asistentes: acceso concedido a "${grant.name}" por ${grant.user}.`);
            return issueTokens(grant);
        },

        async exchangeRefreshToken(client, refreshToken, _scopes, resource) {
            checkResource(resource);
            const h = hash(refreshToken);
            const now = Date.now();
            const grant = data().grants.find(g => g.clientId === client.client_id && g.refreshExpires > now
                && (g.refreshHash === h || (g.previousRefreshHash === h && g.previousRefreshUntil > now)));
            if (!grant || !userStillValid(grant.user)) throw new InvalidGrantError('El acceso ha caducado o se ha retirado');
            return issueTokens(grant);
        },

        async verifyAccessToken(token) {
            const h = hash(token);
            const now = Date.now();
            for (const grant of data().grants) {
                const access = (grant.access || []).find(a => a.hash === h);
                if (!access) continue;
                if (access.expires <= now || !userStillValid(grant.user)) break;
                if (now - (grant.lastUsedAt || 0) > LAST_USED_SAVE_MS) {
                    grant.lastUsedAt = now;
                    store.save();
                }
                return { token, clientId: grant.clientId, scopes: [SCOPE], expiresAt: Math.floor(access.expires / 1000), resource: mcpUrl, extra: { app: grant.name, grantId: grant.id } };
            }
            throw new InvalidTokenError('Acceso no válido, caducado o retirado');
        },

        async revokeToken(client, { token }) {
            const h = hash(token);
            const grant = data().grants.find(g => g.clientId === client.client_id
                && (g.refreshHash === h || (g.access || []).some(a => a.hash === h)));
            if (grant) revokeGrant(grant.id);
        },
    };

    function revokeGrant(id) {
        const d = data();
        const grant = d.grants.find(g => g.id === id);
        if (!grant) return false;
        d.grants = d.grants.filter(g => g !== grant);
        store.save();
        console.log(`Asistentes: acceso de "${grant.name}" retirado.`);
        return true;
    }

    function revokeUser(username) {
        const d = data();
        const before = d.grants.length;
        d.grants = d.grants.filter(g => g.user !== username);
        if (d.grants.length !== before) store.save();
    }

    // El límite por dirección usa la IP que indica el alojamiento
    const limit = (windowMs, max) => ({ rateLimit: { windowMs, max, validate: false, keyGenerator: (req) => req.ip || 'desconocida' } });

    return {
        mcpUrl,
        router: mcpAuthRouter({
            provider,
            issuerUrl,
            resourceServerUrl: mcpUrl,
            scopesSupported: [SCOPE],
            resourceName: 'WA Automator',
            // Sin caducidad propia: el acceso ya caduca por falta de uso
            clientRegistrationOptions: { clientSecretExpirySeconds: 0, ...limit(60 * 60 * 1000, 20) },
            authorizationOptions: limit(15 * 60 * 1000, 60),
            tokenOptions: limit(15 * 60 * 1000, 60),
            revocationOptions: limit(15 * 60 * 1000, 60),
        }),
        requireAccess: requireBearerAuth({
            verifier: provider,
            requiredScopes: [SCOPE],
            resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
            expectedResource: mcpUrl,
        }),

        // --- Página /conectar ---
        describeRequest(id) {
            sweep(requests, MAX_PENDING + 1);
            const r = requests.get(String(id));
            if (!r) return null;
            const local = isLoopback(r.redirectUri);
            return { host: new URL(r.redirectUri).host, local, app: appFor(r.redirectUri) };
        },
        // Devuelve la dirección a la que hay que volver (con el código o con el rechazo)
        resolveRequest(id, { approve, user }) {
            sweep(requests, MAX_PENDING + 1);
            const r = requests.get(String(id));
            if (!r) return null;
            requests.delete(String(id));
            const target = new URL(r.redirectUri);
            if (approve) {
                sweep(codes, MAX_PENDING);
                const code = randomToken();
                codes.set(hash(code), { clientId: r.clientId, redirectUri: r.redirectUri, codeChallenge: r.codeChallenge, user, expires: Date.now() + CODE_TTL_MS });
                target.searchParams.set('code', code);
            } else {
                target.searchParams.set('error', 'access_denied');
            }
            if (r.state !== undefined) target.searchParams.set('state', r.state);
            return target.href;
        },

        // --- Panel ---
        listGrants: () => data().grants
            .filter(g => g.refreshExpires > Date.now())
            .map(g => ({ id: g.id, name: g.name, createdAt: g.createdAt, lastUsedAt: g.lastUsedAt || null })),
        revokeGrant,
        revokeUser,
    };
};
