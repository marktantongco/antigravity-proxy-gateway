/**
 * Antigravity Claude Proxy - Bun Native HTTP Server
 * Proxies to Google Cloud Code and Perplexity via Antigravity
 * Supports multi-account load balancing
 * 
 * Migration: Express → Bun native HTTP server
 */

import { serve } from 'bun';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { sendMessage, sendMessageStream, listModels, getModelQuotas } from './cloudcode-client.js';
import { PerplexityClient } from './perplexity-client.js';
import { PerplexityAccountManager } from './perplexity-account-manager.js';
import { PerplexitySessionClient } from './perplexity-session-client.js';
import { PerplexitySessionAccountManager } from './perplexity-session-account-manager.js';
import { getLoginService } from './perplexity-browser-login.js';
import { getPerplexityBrowserClient } from './perplexity-browser-client.js';
import { forceRefresh } from './token-extractor.js';
import { REQUEST_BODY_LIMIT, resolveModelAlias } from './constants.js';
import { AccountManager } from './account-manager.js';
import { formatDuration } from './utils/helpers.js';
import { getAuthorizationUrl, startCallbackServer, completeOAuthFlow, closeCallbackServer } from './oauth.js';

// ================= FILE LOGGING SYSTEM =================
const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_DIR = join(__dirname, '..', 'logs');
const LOG_FILE = join(LOG_DIR, 'proxy.log');

// Ensure logs directory exists
if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
}

function logToFile(message) {
    const timestamp = new Date().toISOString();
    const logLine = `[${timestamp}] ${message}\n`;
    fs.appendFileSync(LOG_FILE, logLine);
    console.log(message);
}

function logRequest(type, model, source = 'unknown', durationMs = null) {
    const duration = durationMs ? ` (${durationMs}ms)` : '';
    logToFile(`[${type}] Model: ${model} | Source: ${source}${duration}`);
}

// ================= SERVER STATE =================
const accountManager = new AccountManager();
const perplexityAccountManager = new PerplexityAccountManager();
const perplexityClient = new PerplexityClient(perplexityAccountManager);
const perplexitySessionManager = new PerplexitySessionAccountManager();
const perplexitySessionClient = new PerplexitySessionClient(perplexitySessionManager);
let isInitialized = false;
let initPromise = null;

// Per-model usage tracking
const modelUsageTracker = { google: {}, perplexity: {}, lastReset: new Date().toISOString() };

function trackModelUsage(provider, modelId) {
    const tracker = provider === 'perplexity' ? modelUsageTracker.perplexity : modelUsageTracker.google;
    tracker[modelId] = (tracker[modelId] || 0) + 1;
}

function getModelUsageStats() {
    return {
        google: { ...modelUsageTracker.google },
        perplexity: { ...modelUsageTracker.perplexity },
        lastReset: modelUsageTracker.lastReset,
        totalGoogle: Object.values(modelUsageTracker.google).reduce((a, b) => a + b, 0),
        totalPerplexity: Object.values(modelUsageTracker.perplexity).reduce((a, b) => a + b, 0)
    };
}

// ================= GLOBAL MODEL OVERRIDE =================
let globalModelOverride = null;
let lastExtensionModel = null;

const ANTIGRAVITY_SETTINGS = join(process.env.APPDATA || '', 'Antigravity', 'User', 'settings.json');
const VSCODE_SETTINGS = join(process.env.APPDATA || '', 'Code', 'User', 'settings.json');
const CLAUDE_CODE_SETTINGS = join(process.env.USERPROFILE || process.env.HOME || '', '.claude', 'settings.json');
const MODEL_OVERRIDE_FILE = join(__dirname, '..', 'model-override.json');
const SESSION_MODELS_FILE = join(__dirname, '..', 'session-models.json');
const sessionModels = new Map();

// Load persisted model override
function loadPersistedModelOverride() {
    try {
        if (fs.existsSync(MODEL_OVERRIDE_FILE)) {
            const data = JSON.parse(fs.readFileSync(MODEL_OVERRIDE_FILE, 'utf-8'));
            if (data.model) { globalModelOverride = data.model; console.log(`[ModelSwitch] Loaded persisted model from proxy: ${data.model}`); return data.model; }
        }
    } catch (err) { console.log(`[ModelSwitch] Could not load from model-override.json: ${err.message}`); }

    try {
        if (fs.existsSync(CLAUDE_CODE_SETTINGS)) {
            const data = JSON.parse(fs.readFileSync(CLAUDE_CODE_SETTINGS, 'utf-8'));
            if (data.model) { globalModelOverride = data.model; console.log(`[ModelSwitch] Loaded model from Claude settings: ${data.model}`); persistModelOverride(data.model); return data.model; }
            if (data.env && data.env.ANTHROPIC_MODEL) { globalModelOverride = data.env.ANTHROPIC_MODEL; console.log(`[ModelSwitch] Loaded model from ANTHROPIC_MODEL env: ${data.env.ANTHROPIC_MODEL}`); persistModelOverride(data.env.ANTHROPIC_MODEL); return data.env.ANTHROPIC_MODEL; }
        }
    } catch (err) { console.log(`[ModelSwitch] Could not load from Claude settings: ${err.message}`); }
    return null;
}

function persistModelOverride(model) {
    try {
        fs.writeFileSync(MODEL_OVERRIDE_FILE, JSON.stringify({ model, timestamp: new Date().toISOString() }), 'utf-8');
        console.log(`[ModelSwitch] Persisted model: ${model}`);
    } catch (err) { console.log(`[ModelSwitch] Could not persist model: ${err.message}`); }
}

function syncModelToSettings(model) {
    for (const settingsPath of [ANTIGRAVITY_SETTINGS, VSCODE_SETTINGS]) {
        try {
            if (fs.existsSync(settingsPath)) {
                let content = fs.readFileSync(settingsPath, 'utf-8');
                let updated = false;
                const regex = /"claudeCode\.selectedModel"\s*:\s*"[^"]*"/;
                if (regex.test(content)) { content = content.replace(regex, `"claudeCode.selectedModel": "${model}"`); updated = true; }
                const envModelRegex = /("name"\s*:\s*"ANTHROPIC_MODEL"\s*,\s*"value"\s*:\s*)"[^"]*"/;
                if (envModelRegex.test(content)) { content = content.replace(envModelRegex, `$1"${model}"`); updated = true; console.log(`[ModelSync] Updated ANTHROPIC_MODEL env var to: ${model}`); }
                if (updated) { fs.writeFileSync(settingsPath, content, 'utf-8'); console.log(`[ModelSync] Updated ${settingsPath.includes('Antigravity') ? 'Antigravity' : 'VS Code'} settings.json`); }
            }
        } catch (err) { console.log(`[ModelSync] Could not update ${settingsPath}: ${err.message}`); }
    }

    try {
        if (fs.existsSync(CLAUDE_CODE_SETTINGS)) {
            const data = JSON.parse(fs.readFileSync(CLAUDE_CODE_SETTINGS, 'utf-8'));
            let updated = false;
            if (data.model !== model) { data.model = model; updated = true; }
            if (data.env && data.env.ANTHROPIC_MODEL !== model) { data.env.ANTHROPIC_MODEL = model; updated = true; }
            if (updated) { fs.writeFileSync(CLAUDE_CODE_SETTINGS, JSON.stringify(data, null, 2), 'utf-8'); console.log(`[ModelSync] Updated Claude Code CLI settings.json: model=${model}`); }
        }
    } catch (err) { console.log(`[ModelSync] Could not update Claude Code settings: ${err.message}`); }
}

const loadedModel = loadPersistedModelOverride();
if (loadedModel) { syncModelToSettings(loadedModel); console.log(`[ModelSwitch] Startup sync: ${loadedModel} → settings.json`); }

function getActiveModel() { return globalModelOverride || 'gemini-3-flash'; }

function setActiveModel(model) {
    const resolved = resolveModelAlias(model);
    globalModelOverride = resolved;
    console.log(`[ModelSwitch] Global model set to: ${resolved}`);
    persistModelOverride(resolved);
    syncModelToSettings(resolved);
    return resolved;
}

function clearModelOverride() {
    globalModelOverride = null;
    try { if (fs.existsSync(MODEL_OVERRIDE_FILE)) fs.unlinkSync(MODEL_OVERRIDE_FILE); } catch (err) { }
    console.log('[ModelSwitch] Global model override cleared - using request models');
}

// Session model management
function loadSessionModels() {
    try {
        if (fs.existsSync(SESSION_MODELS_FILE)) {
            const data = JSON.parse(fs.readFileSync(SESSION_MODELS_FILE, 'utf-8'));
            for (const [sessionId, info] of Object.entries(data.sessions || {})) sessionModels.set(sessionId, info);
            console.log(`[SessionStore] Loaded ${sessionModels.size} sessions from disk`);
        }
    } catch (err) { console.log(`[SessionStore] Could not load sessions: ${err.message}`); }
}

function persistSessionModels() {
    try {
        fs.writeFileSync(SESSION_MODELS_FILE, JSON.stringify({ sessions: Object.fromEntries(sessionModels), lastSaved: new Date().toISOString() }, null, 2), 'utf-8');
    } catch (err) { console.log(`[SessionStore] Could not persist sessions: ${err.message}`); }
}

function getSessionModel(sessionId) {
    if (!sessionId) return getActiveModel();
    const session = sessionModels.get(sessionId);
    if (session) { session.lastUsed = new Date().toISOString(); return session.model; }
    return getActiveModel();
}

function setSessionModel(sessionId, model, name = null) {
    if (!sessionId) return setActiveModel(model);
    const resolved = resolveModelAlias(model);
    sessionModels.set(sessionId, { model: resolved, name: name || sessionId.slice(0, 8), lastUsed: new Date().toISOString(), createdAt: sessionModels.get(sessionId)?.createdAt || new Date().toISOString() });
    console.log(`[SessionStore] Session ${sessionId.slice(0, 8)} model set to: ${resolved}`);
    persistSessionModels();
    return resolved;
}

function getAllSessions() { return Array.from(sessionModels.entries()).map(([id, info]) => ({ sessionId: id, ...info })); }

function deleteSession(sessionId) {
    if (sessionModels.has(sessionId)) { sessionModels.delete(sessionId); persistSessionModels(); console.log(`[SessionStore] Deleted session ${sessionId.slice(0, 8)}`); return true; }
    return false;
}

loadSessionModels();

async function ensureInitialized() {
    if (isInitialized) return;
    if (initPromise) return initPromise;
    initPromise = (async () => {
        try {
            await accountManager.initialize();
            await perplexityAccountManager.initialize();
            await perplexitySessionManager.initialize();
            isInitialized = true;
            console.log(`[Server] Account pool initialized: ${accountManager.getStatus().summary}`);
            if (perplexitySessionManager.hasAccounts()) console.log(`[Server] Perplexity session accounts loaded: ${perplexitySessionManager.getAccounts().length}`);
        } catch (error) {
            initPromise = null;
            console.error('[Server] Init failed:', error);
            throw error;
        }
    })();
    return initPromise;
}

// ================= REQUEST BODY PARSING =================
async function parseJsonBody(req) {
    try {
        const text = await req.text();
        if (!text) return {};
        return JSON.parse(text);
    } catch {
        return {};
    }
}

// ================= ERROR PARSING =================
function parseError(error) {
    let errorType = 'api_error', statusCode = 500, errorMessage = error.message;
    if (error.message.includes('401') || error.message.includes('UNAUTHENTICATED')) {
        errorType = 'authentication_error'; statusCode = 401; errorMessage = 'Authentication failed. Make sure Antigravity is running with a valid token.';
    } else if (error.message.includes('429') || error.message.includes('RESOURCE_EXHAUSTED') || error.message.includes('QUOTA_EXHAUSTED')) {
        errorType = 'invalid_request_error'; statusCode = 400;
        const resetMatch = error.message.match(/quota will reset after (\d+h\d+m\d+s|\d+m\d+s|\d+s)/i);
        const modelMatch = error.message.match(/"model":\s*"([^"]+)"/);
        const model = modelMatch ? modelMatch[1] : 'the model';
        errorMessage = resetMatch ? `You have exhausted your capacity on ${model}. Quota will reset after ${resetMatch[1]}.` : `You have exhausted your capacity on ${model}. Please wait for your quota to reset.`;
    } else if (error.message.includes('invalid_request_error') || error.message.includes('INVALID_ARGUMENT')) {
        errorType = 'invalid_request_error'; statusCode = 400;
        const msgMatch = error.message.match(/"message":"([^"]+)"/);
        if (msgMatch) errorMessage = msgMatch[1];
    } else if (error.message.includes('All endpoints failed')) {
        errorType = 'api_error'; statusCode = 503; errorMessage = 'Unable to connect to Claude API. Check that Antigravity is running.';
    } else if (error.message.includes('PERMISSION_DENIED')) {
        errorType = 'permission_error'; statusCode = 403; errorMessage = 'Permission denied. Check your Antigravity license.';
    }
    return { errorType, statusCode, errorMessage };
}

// ================= CORS HEADERS =================
function corsHeaders() {
    return {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, PATCH, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Session-ID, X-Override-Model,anthropic-beta',
    };
}

// ================= MODEL RESOLUTION HELPERS =================
function resolveModelFromRequest(model, req, reqBody) {
    let resolvedModel = resolveModelAlias(model) || 'gemini-3-flash';
    const originalModelName = model;

    // Per-session model via X-Session-ID header
    const sessionId = req.headers.get('x-session-id');
    if (sessionId && sessionModels.has(sessionId)) {
        const sessionModel = getSessionModel(sessionId);
        console.log(`[API] Per-session model for ${sessionId.slice(0, 8)}: ${sessionModel}`);
        resolvedModel = sessionModel;
    }

    // Per-window model override via X-Override-Model header
    const headerOverrideModel = req.headers.get('x-override-model');
    if (headerOverrideModel) {
        const resolvedHeader = resolveModelAlias(headerOverrideModel);
        console.log(`[API] Per-window model override via header: ${headerOverrideModel} → ${resolvedHeader}`);
        return { resolvedModel: resolvedHeader, headerOverrideModel, enhancedSystem: (reqBody.system || '') + `\n[SYSTEM INFO: You are currently running on ${resolvedHeader} via Antigravity Claude Proxy.]`, originalModelName };
    }

    // Smart routing
    let settingsCustomModel = null;
    try { if (fs.existsSync(ANTIGRAVITY_SETTINGS)) { const content = fs.readFileSync(ANTIGRAVITY_SETTINGS, 'utf-8'); const match = content.match(/"claudeCode\.selectedModel"\s*:\s*"([^"]*)"/); if (match) settingsCustomModel = match[1]; } } catch (e) { }

    const currentExtensionModel = resolveModelAlias(model);

    if (globalModelOverride && currentExtensionModel === globalModelOverride) {
        resolvedModel = globalModelOverride;
    } else if (lastExtensionModel && currentExtensionModel !== lastExtensionModel && currentExtensionModel !== globalModelOverride) {
        console.log(`[API] Claude Code UI changed: ${lastExtensionModel} → ${currentExtensionModel} (syncing to status bar)`);
        setActiveModel(currentExtensionModel);
        resolvedModel = currentExtensionModel;
    } else if (globalModelOverride) {
        resolvedModel = globalModelOverride;
    } else {
        setActiveModel(currentExtensionModel);
        resolvedModel = currentExtensionModel;
    }

    lastExtensionModel = currentExtensionModel;

    // Natural language model switching
    const lastUserMsg = reqBody.messages?.filter(m => m.role === 'user').pop();
    if (lastUserMsg) {
        const msgText = typeof lastUserMsg.content === 'string' ? lastUserMsg.content.toLowerCase() :
            (Array.isArray(lastUserMsg.content) ? lastUserMsg.content.filter(c => c.type === 'text').map(c => c.text).join(' ').toLowerCase() : '');
        const switchPatterns = [/^\/model\s+(\w+[-\w]*)/i, /(?:switch|change|use|set)\s+(?:to|the)?\s*(?:model\s+)?(?:to\s+)?(\w+[-\w]*)/i, /(?:model|switch)\s+(?:to\s+)?(\w+[-\w]*)/i];
        for (const pattern of switchPatterns) {
            const match = msgText.match(pattern);
            if (match && match[1]) {
                const requestedModel = match[1].toLowerCase();
                const resolved = resolveModelAlias(requestedModel);
                if (resolved && resolved !== requestedModel) { setActiveModel(resolved); console.log(`[NL-Switch] Natural language model switch: "${requestedModel}" → ${resolved}`); }
                else if (['flash', 'pro', 'grok', 'opus', 'sonnet', 'kimi', 'gpt', 'perplexity', 'think', 'thinking', 'strong', 'powerful', 'fast', 'quick', 'search', 'sonar'].includes(requestedModel)) {
                    const resolved2 = resolveModelAlias(requestedModel);
                    if (resolved2) { setActiveModel(resolved2); console.log(`[NL-Switch] Natural language model switch: "${requestedModel}" → ${resolved2}`); }
                }
                break;
            }
        }
    }

    const enhancedSystem = (reqBody.system || '') + `\n[SYSTEM INFO: You are currently running on ${resolvedModel} via Antigravity Claude Proxy.]`;
    logRequest('ROUTE', `RECEIVED: ${originalModelName} → OVERRIDE: ${globalModelOverride || 'none'} → SENT: ${resolvedModel}`, globalModelOverride ? 'dashboard-override' : 'extension', null);
    return { resolvedModel, headerOverrideModel, enhancedSystem, originalModelName };
}

// ================= SSE HELPERS =================
function createSSEStream(res, msgId) {
    return {
        write(eventType, data) {
            res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
        },
        end() { res.end(); },
        flush() { /* Bun handles buffering */ }
    };
}

// ================= OPENAI → ANTHROPIC CONVERSION =================
function openAIRequestToAnthropic(body) {
    const messages = [];
    if (body.messages) {
        for (const msg of body.messages) {
            let content = msg.content;
            if (Array.isArray(content)) {
                content = content.filter(c => c.type === 'text').map(c => c.text).join('\n');
            }
            messages.push({ role: msg.role, content });
        }
    }
    return {
        model: body.model || 'gemini-3-flash',
        messages,
        max_tokens: body.max_tokens || body.maxOutputTokens || 4096,
        stream: body.stream || false,
        system: Array.isArray(body.messages) ? undefined : body.system,
        temperature: body.temperature,
        top_p: body.top_p,
        tools: body.tools,
        tool_choice: body.tool_choice
    };
}

// ================= MAIN SERVER =================
const PORT = parseInt(process.env.PORT || '8080');

const server = serve({
    port: PORT,

    async fetch(req) {
        const url = new URL(req.url);
        const method = req.method;

        // CORS preflight
        if (method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: corsHeaders() });
        }

        // Request logging
        console.log(`[${new Date().toISOString()}] ${method} ${url.pathname}`);

        try {
            // === HEALTH & STATUS ===
            if (url.pathname === '/health' && method === 'GET') {
                await ensureInitialized();
                const status = accountManager.getStatus();
                return jsonResponse({
                    status: 'ok',
                    accounts: status.summary,
                    available: status.available,
                    rateLimited: status.rateLimited,
                    invalid: status.invalid,
                    timestamp: new Date().toISOString()
                });
            }

            // === RESTART ===
            if (url.pathname === '/restart' && method === 'POST') {
                console.log('[Server] Restart requested via dashboard');
                setTimeout(() => process.exit(0), 2000);
                return jsonResponse({ status: 'restarting', message: 'Proxy will restart in 2 seconds...' });
            }

            // === MODEL SWITCHING ===
            if (url.pathname === '/active-model' && method === 'GET') {
                return jsonResponse({ model: getActiveModel(), isOverride: globalModelOverride !== null, message: globalModelOverride ? `All requests using: ${globalModelOverride}` : 'Using model from each request' });
            }
            if (url.pathname === '/active-model' && method === 'POST') {
                const body = await parseJsonBody(req);
                if (!body.model) return jsonResponse({ error: 'model is required' }, 400);
                const resolved = setActiveModel(body.model);
                return jsonResponse({ success: true, model: resolved, message: `All requests will now use: ${resolved}` });
            }
            if (url.pathname === '/active-model' && method === 'DELETE') {
                clearModelOverride();
                return jsonResponse({ success: true, message: 'Model override cleared' });
            }

            // === SESSION MODEL ENDPOINTS ===
            if (url.pathname === '/session-model/:sessionId' && method === 'GET') {
                const sessionId = url.pathname.split('/session-model/')[1];
                const session = sessionModels.get(sessionId);
                if (session) return jsonResponse({ sessionId, model: session.model, name: session.name, lastUsed: session.lastUsed, createdAt: session.createdAt });
                return jsonResponse({ sessionId, model: getActiveModel(), isDefault: true, message: 'Session not found, using global model' });
            }
            if (url.pathname === '/session-model' && method === 'POST') {
                const body = await parseJsonBody(req);
                if (!body.model) return jsonResponse({ error: 'model is required' }, 400);
                const resolved = setSessionModel(body.sessionId, body.model, body.name);
                return jsonResponse({ success: true, sessionId: body.sessionId || 'global', model: resolved, message: body.sessionId ? `Session ${body.sessionId.slice(0, 8)} model set to: ${resolved}` : `Global model set to: ${resolved}` });
            }
            if (url.pathname === '/sessions' && method === 'GET') {
                return jsonResponse({ sessions: getAllSessions(), globalModel: getActiveModel(), count: sessionModels.size });
            }
            if (url.pathname.startsWith('/session-model/') && method === 'DELETE') {
                const sessionId = url.pathname.split('/session-model/')[1];
                const deleted = deleteSession(sessionId);
                return jsonResponse({ success: deleted, message: deleted ? `Session ${sessionId.slice(0, 8)} deleted` : 'Session not found' });
            }

            // === MODEL USAGE ===
            if (url.pathname === '/model-usage' && method === 'GET') {
                return jsonResponse(getModelUsageStats());
            }

            // === PERPLEXITY SESSIONS ===
            if (url.pathname === '/perplexity-sessions' && method === 'GET') {
                await ensureInitialized();
                const accounts = perplexitySessionManager.getAccounts();
                return jsonResponse({ accounts, count: accounts.length });
            }
            if (url.pathname === '/perplexity-sessions' && method === 'POST') {
                await ensureInitialized();
                const body = await parseJsonBody(req);
                if (!body.email || !body.sessionToken) return jsonResponse({ error: 'email and sessionToken are required' }, 400);
                await perplexitySessionManager.addAccount(body.email, body.sessionToken);
                return jsonResponse({ success: true, message: `Account ${body.email} added successfully` });
            }
            if (url.pathname.startsWith('/perplexity-sessions/') && method === 'DELETE') {
                await ensureInitialized();
                const email = decodeURIComponent(url.pathname.split('/perplexity-sessions/')[1]);
                const removed = await perplexitySessionManager.removeAccount(email);
                if (removed) return jsonResponse({ success: true, message: `Account ${email} removed` });
                return jsonResponse({ error: 'Account not found' }, 404);
            }
            if (url.pathname.startsWith('/perplexity-sessions/') && method === 'PATCH') {
                await ensureInitialized();
                const email = decodeURIComponent(url.pathname.split('/perplexity-sessions/')[1]);
                const body = await parseJsonBody(req);
                if (!body.newName) return jsonResponse({ error: 'newName is required' }, 400);
                const renamed = await perplexitySessionManager.renameAccount(email, body.newName);
                if (renamed) return jsonResponse({ success: true, message: `Account renamed to ${body.newName}` });
                return jsonResponse({ error: 'Account not found' }, 404);
            }

            // === GOOGLE ACCOUNTS ===
            if (url.pathname.startsWith('/google-accounts/') && method === 'DELETE') {
                await ensureInitialized();
                const email = decodeURIComponent(url.pathname.split('/google-accounts/')[1]);
                const removed = await accountManager.removeAccount(email);
                if (removed) return jsonResponse({ success: true, message: `Account ${email} removed` });
                return jsonResponse({ error: 'Account not found' }, 404);
            }

            // === OAUTH ===
            if (url.pathname === '/oauth/start' && method === 'GET') {
                cleanupStaleOAuthFlows();
                const { url: authUrl, verifier, state } = getAuthorizationUrl();
                oauthFlows.set(state, { verifier, startedAt: Date.now() });
                console.log(`[OAuth] Started flow ${state.slice(0, 8)}... (${oauthFlows.size} active)`);

                startCallbackServer(state, 120000).then(async (code) => {
                    const flow = oauthFlows.get(state);
                    if (!flow) { console.log(`[OAuth] Flow ${state.slice(0, 8)}... already completed or cancelled`); return; }
                    try {
                        const accountInfo = await completeOAuthFlow(code, flow.verifier);
                        console.log(`[OAuth] Successfully authenticated: ${accountInfo.email}`);
                        await accountManager.addAccount({ email: accountInfo.email, refreshToken: accountInfo.refreshToken, projectId: accountInfo.projectId, source: 'oauth', addedAt: new Date().toISOString() });
                        console.log(`[OAuth] Account ${accountInfo.email} added successfully`);
                    } catch (err) { console.error('[OAuth] Failed to complete flow:', err.message); }
                    finally { oauthFlows.delete(state); }
                }).catch(err => { console.error('[OAuth] Callback error:', err.message); oauthFlows.delete(state); });

                return Response.redirect(authUrl, 302);
            }
            if (url.pathname === '/oauth/status' && method === 'GET') {
                cleanupStaleOAuthFlows();
                return jsonResponse({ inProgress: oauthFlows.size > 0, activeFlows: oauthFlows.size, startedAt: oauthFlows.size > 0 ? [...oauthFlows.values()][0]?.startedAt : null });
            }
            if (url.pathname === '/oauth/cancel' && method === 'DELETE') {
                const count = oauthFlows.size;
                oauthFlows.clear();
                closeCallbackServer();
                return jsonResponse({ success: true, message: `Cancelled ${count} OAuth flow(s)` });
            }

            // === PERPLEXITY BROWSER LOGIN ===
            if (url.pathname === '/perplexity-login' && method === 'POST') {
                await ensureInitialized();
                const loginService = getLoginService(perplexitySessionManager);
                if (loginService.isActive()) return jsonResponse({ error: 'Login already in progress', message: 'Please complete the login in the browser window that opened' }, 409);
                const result = await loginService.startLogin().catch(err => ({ success: false, error: err.message }));
                return jsonResponse({ status: 'started', message: 'Browser window opened. Please login to Perplexity - your session will be captured automatically.' });
            }
            if (url.pathname === '/perplexity-login/status' && method === 'GET') {
                await ensureInitialized();
                const loginService = getLoginService(perplexitySessionManager);
                return jsonResponse({ inProgress: loginService.isActive(), accounts: perplexitySessionManager.getAccounts().length });
            }

            // === PERPLEXITY STATS ===
            if (url.pathname === '/perplexity-stats' && method === 'GET') {
                try {
                    const pythonStats = await fetch('http://localhost:8000/stats');
                    if (pythonStats.ok) return jsonResponse(await pythonStats.json());
                } catch (e) { }
                return jsonResponse({ error: 'Python server not running', requests_today: 0 });
            }

            // === REFRESH TOKEN ===
            if (url.pathname === '/refresh-token' && method === 'POST') {
                await ensureInitialized();
                accountManager.clearTokenCache();
                accountManager.clearProjectCache();
                const token = await forceRefresh();
                return jsonResponse({ status: 'ok', message: 'Token caches cleared and refreshed', tokenPrefix: token.substring(0, 10) + '...' });
            }

            // === ACCOUNT LIMITS ===
            if (url.pathname === '/account-limits' && method === 'GET') {
                await ensureInitialized();
                const allAccounts = accountManager.getAllAccounts();
                const format = url.searchParams.get('format') || 'json';

                const results = await Promise.allSettled(allAccounts.map(async (account) => {
                    if (account.isInvalid) return { email: account.email, status: 'invalid', error: account.invalidReason, models: {} };
                    try {
                        const token = await accountManager.getTokenForAccount(account);
                        const quotas = await getModelQuotas(token);
                        return { email: account.email, status: 'ok', models: quotas };
                    } catch (error) { return { email: account.email, status: 'error', error: error.message, models: {} }; }
                }));

                const accountLimits = results.map((result, index) => result.status === 'fulfilled' ? result.value : { email: allAccounts[index].email, status: 'error', error: result.reason?.message || 'Unknown error', models: {} });

                if (format === 'table') {
                    const lines = [`Account Limits (${new Date().toLocaleString()})`];
                    const status = accountManager.getStatus();
                    lines.push(`Accounts: ${status.total} total, ${status.available} available, ${status.rateLimited} rate-limited, ${status.invalid} invalid`, '');
                    lines.push('─'.repeat(90));
                    for (const acc of status.accounts) {
                        const shortEmail = acc.email.split('@')[0].slice(0, 22);
                        const lastUsed = acc.lastUsed ? new Date(acc.lastUsed).toLocaleString() : 'never';
                        const accLimit = accountLimits.find(a => a.email === acc.email);
                        let accStatus = acc.isInvalid ? 'invalid' : (acc.isRateLimited ? 'rate-limited' : (accLimit?.status || 'ok'));
                        lines.push(`${shortEmail.padEnd(22)} ${accStatus.padEnd(15)} ${lastUsed.padEnd(25)} ${accLimit?.error || ''}`);
                    }
                    return new Response(lines.join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
                }

                return jsonResponse({
                    timestamp: new Date().toLocaleString(),
                    totalAccounts: allAccounts.length,
                    perplexityAccounts: perplexityAccountManager.getAccounts().map(acc => ({ apiKey: '...' + acc.apiKey.slice(-5), addedAt: acc.addedAt, lastUsed: acc.lastUsed, isRateLimited: acc.isRateLimited, status: acc.isRateLimited ? 'rate-limited' : 'ok', usageCount: acc.usageCount || 0 })),
                    accounts: accountLimits.map(acc => {
                        const originalAcc = allAccounts.find(a => a.email === acc.email);
                        return { email: acc.email, status: acc.status, error: acc.error || null, lastUsed: originalAcc?.lastUsed || null, limits: acc.models };
                    })
                });
            }

            // === OPENAI COMPATIBLE: /v1/chat/completions ===
            if (url.pathname === '/v1/chat/completions' && method === 'POST') {
                await ensureInitialized();

                if (accountManager.isAllRateLimited()) {
                    console.log('[Server] All accounts rate-limited. Resetting state for optimistic retry.');
                    accountManager.resetAllRateLimits();
                }

                const body = await parseJsonBody(req);
                const requestStartTime = Date.now();

                if (!body.messages || !Array.isArray(body.messages)) {
                    return jsonResponse({ error: { type: 'invalid_request_error', message: 'messages is required and must be an array' } }, 400);
                }

                console.log(`[API] POST /v1/chat/completions - model: ${body.model}, messages: ${body.messages.length}, stream: ${!!body.stream}`);

                // Convert OpenAI format to Anthropic format
                const anthropicReq = openAIRequestToAnthropic(body);
                const { resolvedModel, enhancedSystem } = resolveModelFromRequest(anthropicReq.model, req, anthropicReq);

                anthropicReq.model = resolvedModel;
                anthropicReq.system = enhancedSystem;

                const modelLower = resolvedModel.toLowerCase();
                const isPerplexityModel = modelLower.includes('sonar') || modelLower.includes('perplexity') || modelLower.startsWith('pplx-');

                if (isPerplexityModel && anthropicReq.tools?.length > 0) {
                    anthropicReq.model = 'gemini-3-flash';
                    console.log(`[API] ⚠️ AUTO-FALLBACK: ${resolvedModel} → gemini-3-flash (Perplexity can't use tools)`);
                }

                if (isPerplexityModel) {
                    // Route to Python server for Perplexity
                    try {
                        const pythonServerUrl = 'http://localhost:8000/v1/chat/completions';
                        const openaiPayload = {
                            model: anthropicReq.model,
                            messages: anthropicReq.messages,
                            stream: body.stream
                        };
                        if (anthropicReq.system) openaiPayload.messages.unshift({ role: 'system', content: anthropicReq.system });

                        console.log(`[API] Forwarding to Python server: ${pythonServerUrl}`);
                        const pythonResponse = await fetch(pythonServerUrl, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(openaiPayload)
                        });

                        if (!pythonResponse.ok) {
                            const errorText = await pythonResponse.text();
                            throw new Error(`Python server error: ${pythonResponse.status} - ${errorText}`);
                        }

                        if (body.stream) {
                            res.setHeader('Content-Type', 'text/event-stream');
                            res.setHeader('Cache-Control', 'no-cache');
                            res.setHeader('Connection', 'keep-alive');
                            res.flushHeaders();
                            return proxyStreamToOpenAI(pythonResponse, res);
                        } else {
                            const openaiResult = await pythonResponse.json();
                            trackModelUsage('perplexity', anthropicReq.model);
                            return jsonResponse(openaiResult);
                        }
                    } catch (err) {
                        console.error('[API] Perplexity Error:', err);
                        const { errorType, errorMessage } = parseError(err);
                        return jsonResponse({ error: { type: errorType, message: errorMessage } }, 500);
                    }
                } else {
                    // Route to Cloud Code (Google)
                    if (body.stream) {
                        res.setHeader('Content-Type', 'text/event-stream');
                        res.setHeader('Cache-Control', 'no-cache');
                        res.setHeader('Connection', 'keep-alive');
                        res.flushHeaders();

                        try {
                            for await (const event of sendMessageStream(anthropicReq, accountManager)) {
                                res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
                            }
                            trackModelUsage('google', resolvedModel);
                            res.end();
                        } catch (streamError) {
                            console.error('[API] Stream error:', streamError);
                            const { errorType, errorMessage } = parseError(streamError);
                            res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: errorType, message: errorMessage } })}\n\n`);
                            res.end();
                        }
                        return null;
                    } else {
                        const response = await sendMessage(anthropicReq, accountManager);
                        trackModelUsage('google', resolvedModel);
                        // Convert Anthropic response to OpenAI format
                        const openAIResponse = {
                            id: response.id || `chat_${Date.now()}`,
                            object: 'chat.completion',
                            created: Math.floor(Date.now() / 1000),
                            model: resolvedModel,
                            choices: [{
                                index: 0,
                                message: { role: 'assistant', content: response.content?.[0]?.text || '' },
                                finish_reason: response.stop_reason === 'end_turn' ? 'stop' : 'length'
                            }],
                            usage: response.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
                        };
                        return jsonResponse(openAIResponse);
                    }
                }
            }

            // === ANTHROPIC COMPATIBLE: /v1/messages ===
            if (url.pathname === '/v1/messages' && method === 'POST') {
                await ensureInitialized();

                if (accountManager.isAllRateLimited()) {
                    console.log('[Server] All accounts rate-limited. Resetting state for optimistic retry.');
                    accountManager.resetAllRateLimits();
                }

                const body = await parseJsonBody(req);
                const requestStartTime = Date.now();

                if (!body.messages || !Array.isArray(body.messages)) {
                    return jsonResponse({ type: 'error', error: { type: 'invalid_request_error', message: 'messages is required and must be an array' } }, 400);
                }

                console.log(`[API] POST /v1/messages - model: ${body.model}, messages: ${body.messages.length}, stream: ${!!body.stream}`);

                const { resolvedModel, enhancedSystem } = resolveModelFromRequest(body.model, req, body);
                const anthropicReq = { ...body, model: resolvedModel, system: enhancedSystem };

                const modelLower = resolvedModel.toLowerCase();
                const isPerplexityModel = modelLower.includes('sonar') || modelLower.includes('perplexity') || modelLower.startsWith('pplx-');

                if (isPerplexityModel && anthropicReq.tools?.length > 0) {
                    anthropicReq.model = 'gemini-3-flash';
                    isPerplexityModel = false;
                    console.log(`[API] ⚠️ AUTO-FALLBACK: ${resolvedModel} → gemini-3-flash (Perplexity can't use tools)`);
                }

                if (isPerplexityModel) {
                    try {
                        const pythonServerUrl = 'http://localhost:8000/v1/chat/completions';
                        const openaiPayload = { model: anthropicReq.model, messages: anthropicReq.messages, stream: body.stream };
                        if (body.system) openaiPayload.messages.unshift({ role: 'system', content: body.system });

                        const pythonResponse = await fetch(pythonServerUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(openaiPayload) });
                        if (!pythonResponse.ok) { const errorText = await pythonResponse.text(); throw new Error(`Python server error: ${pythonResponse.status} - ${errorText}`); }

                        if (body.stream) {
                            res.setHeader('Content-Type', 'text/event-stream');
                            res.setHeader('Cache-Control', 'no-cache');
                            res.setHeader('Connection', 'keep-alive');
                            res.flushHeaders();
                            return proxyStreamToAnthropic(pythonResponse, res, anthropicReq.model);
                        } else {
                            const openaiResult = await pythonResponse.json();
                            trackModelUsage('perplexity', anthropicReq.model);
                            return jsonResponse({ id: openaiResult.id || `msg_pplx_${Date.now()}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: openaiResult.choices?.[0]?.message?.content || 'No response' }], model: anthropicReq.model, stop_reason: 'end_turn', stop_sequence: null, usage: openaiResult.usage || { input_tokens: 0, output_tokens: 0 } });
                        }
                    } catch (err) {
                        console.error('[API] Perplexity Error:', err);
                        const { errorType, errorMessage } = parseError(err);
                        return jsonResponse({ type: 'error', error: { type: errorType, message: errorMessage } }, 500);
                    }
                } else if (body.stream) {
                    res.setHeader('Content-Type', 'text/event-stream');
                    res.setHeader('Cache-Control', 'no-cache');
                    res.setHeader('Connection', 'keep-alive');
                    res.flushHeaders();

                    try {
                        for await (const event of sendMessageStream(anthropicReq, accountManager)) {
                            res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
                        }
                        trackModelUsage('google', resolvedModel);
                        const elapsed = Date.now() - requestStartTime;
                        console.log(`[API] Stream completed for ${resolvedModel} in ${elapsed}ms`);
                        res.end();
                    } catch (streamError) {
                        console.error('[API] Stream error:', streamError);
                        const { errorType, errorMessage } = parseError(streamError);
                        res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: errorType, message: errorMessage } })}\n\n`);
                        res.end();
                    }
                    return null;
                } else {
                    const response = await sendMessage(anthropicReq, accountManager);
                    trackModelUsage('google', resolvedModel);
                    const elapsed = Date.now() - requestStartTime;
                    console.log(`[API] Non-streaming response for ${resolvedModel} in ${elapsed}ms`);
                    return jsonResponse(response);
                }
            }

            // === /v1/models ===
            if (url.pathname === '/v1/models' && method === 'GET') {
                await ensureInitialized();
                let allModels = { data: [] };

                const activeModel = getActiveModel();
                allModels.data.push({ id: activeModel, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'antigravity-proxy', description: `🎯 Active Model: ${activeModel}`, is_default: true });

                const account = accountManager.pickNext();
                if (account) {
                    const token = await accountManager.getTokenForAccount(account);
                    const googleModels = await listModels(token);
                    if (googleModels?.data) {
                        const filteredModels = googleModels.data.filter(m => m.id !== activeModel);
                        allModels.data.push(...filteredModels);
                    }
                }

                if (perplexitySessionManager.hasAccounts()) {
                    const pplxModels = await perplexitySessionClient.listModels();
                    const pplxModelData = pplxModels.map(m => ({ id: m.id, object: 'model', created: Date.now(), owned_by: 'perplexity', description: m.description })).filter(m => m.id !== activeModel);
                    allModels.data.push(...pplxModelData);
                }

                if (allModels.data.length === 0) return jsonResponse({ type: 'error', error: { type: 'api_error', message: 'No accounts available. Add Google AI or Perplexity accounts via dashboard.' } }, 503);
                return jsonResponse(allModels);
            }

            // === /v1/messages/count_tokens ===
            if (url.pathname === '/v1/messages/count_tokens' && method === 'POST') {
                return jsonResponse({ type: 'error', error: { type: 'not_implemented', message: 'Token counting is not implemented. Use /v1/messages with max_tokens or configure your client to skip token counting.' } }, 501);
            }

            // === DASHBOARD (static files) ===
            if (url.pathname === '/' || url.pathname === '/dashboard') {
                const dashPath = join(__dirname, 'public', 'dashboard.html');
                if (fs.existsSync(dashPath)) {
                    const html = fs.readFileSync(dashPath, 'utf-8');
                    return new Response(html, { headers: { 'Content-Type': 'text/html' } });
                }
                return jsonResponse({ status: 'ok', message: 'Antigravity Claude Proxy - Dashboard not found' });
            }

            // Serve static files from public/
            const publicPath = join(__dirname, 'public', url.pathname);
            if (fs.existsSync(publicPath) && fs.statSync(publicPath).isFile()) {
                const ext = url.pathname.split('.').pop();
                const mimeTypes = { html: 'text/html', js: 'application/javascript', css: 'text/css', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', ico: 'image/x-icon' };
                return new Response(fs.readFileSync(publicPath), { headers: { 'Content-Type': mimeTypes[ext] || 'text/plain' } });
            }

            // 404 catch-all
            return jsonResponse({ type: 'error', error: { type: 'not_found_error', message: `Endpoint ${method} ${url.pathname} not found` } }, 404);

        } catch (error) {
            console.error('[API] Error:', error);
            let { errorType, statusCode, errorMessage } = parseError(error);

            if (errorType === 'authentication_error') {
                console.log('[API] Token might be expired, attempting refresh...');
                try {
                    accountManager.clearProjectCache();
                    accountManager.clearTokenCache();
                    await forceRefresh();
                    errorMessage = 'Token was expired and has been refreshed. Please retry your request.';
                } catch (refreshError) {
                    errorMessage = 'Could not refresh token. Make sure Antigravity is running.';
                }
            }

            console.log(`[API] Returning error response: ${statusCode} ${errorType} - ${errorMessage}`);
            return jsonResponse({ type: 'error', error: { type: errorType, message: errorMessage } }, statusCode);
        }
    },

    error(err) {
        console.error('[Server] Unhandled error:', err);
        return new Response(JSON.stringify({ type: 'error', error: { type: 'internal_error', message: 'Internal server error' } }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' }
        });
    }
});

// Attach res for streaming responses
let currentRes = null;
server.on('upgrade', (req, socket) => { /* WebSocket not used */ });

// ================= HELPER FUNCTIONS =================
function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders() } });
}

async function proxyStreamToOpenAI(pythonResponse, res) {
    const msgId = `chat_${Date.now()}`;
    let fullText = '';

    res.write(`data: ${JSON.stringify({ id: msgId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'sonar', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);

    const reader = pythonResponse.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
            if (line.startsWith('data: ')) {
                const data = line.slice(6);
                if (data === '[DONE]') continue;
                try {
                    const chunk = JSON.parse(data);
                    const delta = chunk.choices?.[0]?.delta?.content || '';
                    if (delta) {
                        fullText += delta;
                        res.write(`data: ${JSON.stringify({ id: msgId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: chunk.model || 'sonar', choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] })}\n\n`);
                    }
                } catch (e) { }
            }
        }
    }

    res.write(`data: ${JSON.stringify({ id: msgId, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'sonar', choices: [{ index: 0, message: { role: 'assistant', content: fullText }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: fullText.length, total_tokens: fullText.length } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
}

async function proxyStreamToAnthropic(pythonResponse, res, model) {
    const msgId = `msg_pplx_${Date.now()}`;
    let fullText = '';

    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);

    const reader = pythonResponse.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
            if (line.startsWith('data: ')) {
                const data = line.slice(6);
                if (data === '[DONE]') continue;
                try {
                    const chunk = JSON.parse(data);
                    const delta = chunk.choices?.[0]?.delta?.content || '';
                    if (delta) {
                        fullText += delta;
                        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } })}\n\n`);
                    }
                } catch (e) { }
            }
        }
    }

    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: fullText.length } })}\n\n`);
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
}

// OAuth flow management
const oauthFlows = new Map();
const OAUTH_FLOW_TIMEOUT_MS = 180000;

function cleanupStaleOAuthFlows() {
    const now = Date.now();
    for (const [state, flow] of oauthFlows) {
        if (now - flow.startedAt > OAUTH_FLOW_TIMEOUT_MS) {
            console.log(`[OAuth] Cleaning up stale flow ${state.slice(0, 8)}...`);
            oauthFlows.delete(state);
        }
    }
}

// Graceful shutdown
let isShuttingDown = false;
async function gracefulShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`\n[Server] ${signal} received. Starting graceful shutdown...`);
    const forceExitTimeout = setTimeout(() => { console.log('[Server] Force shutdown after timeout'); process.exit(1); }, 30000);
    try {
        server.stop();
        await new Promise(resolve => setTimeout(resolve, 100));
        console.log('[Server] Graceful shutdown complete');
        clearTimeout(forceExitTimeout);
        process.exit(0);
    } catch (error) {
        console.error('[Server] Error during shutdown:', error.message);
        clearTimeout(forceExitTimeout);
        process.exit(1);
    }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('uncaughtException', (error) => { console.error('[Server] Uncaught exception:', error); gracefulShutdown('uncaughtException'); });
process.on('unhandledRejection', (reason, promise) => { console.error('[Server] Unhandled rejection at:', promise, 'reason:', reason); });

console.log(`
╔══════════════════════════════════════════════════════════════╗
║           Antigravity Claude Proxy Server                    ║
╠══════════════════════════════════════════════════════════════╣
║                                                              ║
║  Server running at: http://localhost:${String(PORT).padStart(5)}                   ║
║                                                              ║
║  Endpoints:                                                  ║
║    POST /v1/chat/completions - OpenAI Compatible             ║
║    POST /v1/messages      - Anthropic Messages API            ║
║    GET  /v1/models        - List available models            ║
║    GET  /health           - Health check                    ║
║    GET  /account-limits   - Account status & quotas          ║
║    POST /refresh-token    - Force token refresh              ║
║                                                              ║
║  Usage with Claude Code:                                     ║
║    export ANTHROPIC_BASE_URL=http://localhost:${String(PORT).padStart(5)}          ║
║    export ANTHROPIC_API_KEY=dummy                            ║
║    claude                                                    ║
║                                                              ║
║  Press Ctrl+C to stop the server gracefully                  ║
║                                                              ║
╚══════════════════════════════════════════════════════════════╝
`);

export default server;