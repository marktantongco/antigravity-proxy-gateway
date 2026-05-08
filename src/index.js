/**
 * Antigravity Claude Proxy - Entry Point
 * Bun native HTTP server for Claude Code gateway
 * 
 * Run: bun run src/index.js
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

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT || '8080');

// ================= FILE LOGGING =================
const LOG_DIR = join(__dirname, '..', 'logs');
const LOG_FILE = join(LOG_DIR, 'proxy.log');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
function logToFile(msg) { fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`); }

// ================= SERVER STATE =================
const accountManager = new AccountManager();
const perplexityAccountManager = new PerplexityAccountManager();
const perplexityClient = new PerplexityClient(perplexityAccountManager);
const perplexitySessionManager = new PerplexitySessionAccountManager();
const perplexitySessionClient = new PerplexitySessionClient(perplexitySessionManager);
let isInitialized = false, initPromise = null;

const modelUsageTracker = { google: {}, perplexity: {}, lastReset: new Date().toISOString() };
function trackModelUsage(provider, modelId) {
    const t = provider === 'perplexity' ? modelUsageTracker.perplexity : modelUsageTracker.google;
    t[modelId] = (t[modelId] || 0) + 1;
}
function getModelUsageStats() {
    return {
        google: { ...modelUsageTracker.google }, perplexity: { ...modelUsageTracker.perplexity },
        lastReset: modelUsageTracker.lastReset,
        totalGoogle: Object.values(modelUsageTracker.google).reduce((a, b) => a + b, 0),
        totalPerplexity: Object.values(modelUsageTracker.perplexity).reduce((a, b) => a + b, 0)
    };
}

// ================= MODEL OVERRIDE =================
let globalModelOverride = null, lastExtensionModel = null;
const ANTIGRAVITY_SETTINGS = join(process.env.APPDATA || '', 'Antigravity', 'User', 'settings.json');
const VSCODE_SETTINGS = join(process.env.APPDATA || '', 'Code', 'User', 'settings.json');
const CLAUDE_CODE_SETTINGS = join(process.env.USERPROFILE || process.env.HOME || '', '.claude', 'settings.json');
const MODEL_OVERRIDE_FILE = join(__dirname, '..', 'model-override.json');
const SESSION_MODELS_FILE = join(__dirname, '..', 'session-models.json');
const sessionModels = new Map();

function loadPersistedModelOverride() {
    try {
        if (fs.existsSync(MODEL_OVERRIDE_FILE)) {
            const d = JSON.parse(fs.readFileSync(MODEL_OVERRIDE_FILE, 'utf-8'));
            if (d.model) { globalModelOverride = d.model; return d.model; }
        }
    } catch (e) {}
    try {
        if (fs.existsSync(CLAUDE_CODE_SETTINGS)) {
            const d = JSON.parse(fs.readFileSync(CLAUDE_CODE_SETTINGS, 'utf-8'));
            if (d.model) { globalModelOverride = d.model; persistModelOverride(d.model); return d.model; }
            if (d.env?.ANTHROPIC_MODEL) { globalModelOverride = d.env.ANTHROPIC_MODEL; persistModelOverride(d.env.ANTHROPIC_MODEL); return d.env.ANTHROPIC_MODEL; }
        }
    } catch (e) {}
    return null;
}
function persistModelOverride(model) {
    try { fs.writeFileSync(MODEL_OVERRIDE_FILE, JSON.stringify({ model, timestamp: new Date().toISOString() }), 'utf-8'); } catch (e) {}
}
function syncModelToSettings(model) {
    for (const sp of [ANTIGRAVITY_SETTINGS, VSCODE_SETTINGS]) {
        try {
            if (fs.existsSync(sp)) {
                let c = fs.readFileSync(sp, 'utf-8');
                let u = false;
                if (/"claudeCode\.selectedModel"\s*:\s*"[^"]*"/.test(c)) { c = c.replace(/"claudeCode\.selectedModel"\s*:\s*"[^"]*"/, `"claudeCode.selectedModel": "${model}"`); u = true; }
                if (/("name"\s*:\s*"ANTHROPIC_MODEL"\s*,\s*"value"\s*:\s*)"[^"]*"/.test(c)) { c = c.replace(/("name"\s*:\s*"ANTHROPIC_MODEL"\s*,\s*"value"\s*:\s*)"[^"]*"/, `$1"${model}"`); u = true; }
                if (u) fs.writeFileSync(sp, c, 'utf-8');
            }
        } catch (e) {}
    }
    try {
        if (fs.existsSync(CLAUDE_CODE_SETTINGS)) {
            const d = JSON.parse(fs.readFileSync(CLAUDE_CODE_SETTINGS, 'utf-8'));
            let u = false;
            if (d.model !== model) { d.model = model; u = true; }
            if (d.env && d.env.ANTHROPIC_MODEL !== model) { d.env.ANTHROPIC_MODEL = model; u = true; }
            if (u) fs.writeFileSync(CLAUDE_CODE_SETTINGS, JSON.stringify(d, null, 2), 'utf-8');
        }
    } catch (e) {}
}
const lm = loadPersistedModelOverride();
if (lm) { syncModelToSettings(lm); console.log(`[ModelSwitch] Startup sync: ${lm} → settings.json`); }

function getActiveModel() { return globalModelOverride || 'gemini-3-flash'; }
function setActiveModel(model) {
    const r = resolveModelAlias(model); globalModelOverride = r;
    console.log(`[ModelSwitch] Global model set to: ${r}`);
    persistModelOverride(r); syncModelToSettings(r); return r;
}
function clearModelOverride() { globalModelOverride = null; try { if (fs.existsSync(MODEL_OVERRIDE_FILE)) fs.unlinkSync(MODEL_OVERRIDE_FILE); } catch (e) {} }

// Session models
function loadSessionModels() {
    try {
        if (fs.existsSync(SESSION_MODELS_FILE)) {
            const d = JSON.parse(fs.readFileSync(SESSION_MODELS_FILE, 'utf-8'));
            for (const [id, info] of Object.entries(d.sessions || {})) sessionModels.set(id, info);
            console.log(`[SessionStore] Loaded ${sessionModels.size} sessions`);
        }
    } catch (e) {}
}
function persistSessionModels() {
    try { fs.writeFileSync(SESSION_MODELS_FILE, JSON.stringify({ sessions: Object.fromEntries(sessionModels), lastSaved: new Date().toISOString() }, null, 2), 'utf-8'); } catch (e) {}
}
function getSessionModel(sid) {
    if (!sid) return getActiveModel();
    const s = sessionModels.get(sid);
    if (s) { s.lastUsed = new Date().toISOString(); return s.model; }
    return getActiveModel();
}
function setSessionModel(sid, model, name = null) {
    if (!sid) return setActiveModel(model);
    const r = resolveModelAlias(model);
    sessionModels.set(sid, { model: r, name: name || sid.slice(0, 8), lastUsed: new Date().toISOString(), createdAt: sessionModels.get(sid)?.createdAt || new Date().toISOString() });
    persistSessionModels(); return r;
}
function getAllSessions() { return Array.from(sessionModels.entries()).map(([id, info]) => ({ sessionId: id, ...info })); }
function deleteSession(sid) { if (sessionModels.has(sid)) { sessionModels.delete(sid); persistSessionModels(); return true; } return false; }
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
            console.log(`[Server] Account pool: ${accountManager.getStatus().summary}`);
        } catch (error) { initPromise = null; console.error('[Server] Init failed:', error); throw error; }
    })();
    return initPromise;
}

// ================= HELPERS =================
async function parseJsonBody(req) { try { const t = await req.text(); return t ? JSON.parse(t) : {}; } catch { return {}; } }
function corsHeaders() { return { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, PATCH, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Session-ID, X-Override-Model, anthropic-beta' }; }
function jsonResponse(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders() } }); }

function parseError(error) {
    let et = 'api_error', sc = 500, em = error.message;
    if (error.message.includes('401') || error.message.includes('UNAUTHENTICATED')) { et = 'authentication_error'; sc = 401; em = 'Authentication failed.'; }
    else if (error.message.includes('429') || error.message.includes('RESOURCE_EXHAUSTED')) { et = 'invalid_request_error'; sc = 400; const rm = error.message.match(/quota will reset after (\d+h\d+m\d+s|\d+m\d+s|\d+s)/i); const mm = error.message.match(/"model":\s*"([^"]+)"/); em = `Exhausted capacity on ${mm?.[1] || 'model'}. ${rm ? `Quota reset after ${rm[1]}.` : 'Please wait.'}`; }
    else if (error.message.includes('invalid_request_error') || error.message.includes('INVALID_ARGUMENT')) { et = 'invalid_request_error'; sc = 400; }
    else if (error.message.includes('All endpoints failed')) { et = 'api_error'; sc = 503; em = 'Unable to connect to Claude API.'; }
    else if (error.message.includes('PERMISSION_DENIED')) { et = 'permission_error'; sc = 403; em = 'Permission denied.'; }
    return { errorType: et, statusCode: sc, errorMessage: em };
}

function resolveModelFromRequest(model, req, body) {
    let resolvedModel = resolveModelAlias(model) || 'gemini-3-flash';
    const sessionId = req.headers.get('x-session-id');
    if (sessionId && sessionModels.has(sessionId)) resolvedModel = getSessionModel(sessionId);

    const headerOverride = req.headers.get('x-override-model');
    if (headerOverride) {
        const r = resolveModelAlias(headerOverride);
        return { resolvedModel: r, headerOverrideModel: headerOverride, enhancedSystem: (body.system || '') + `\n[SYSTEM INFO: Running on ${r} via Antigravity.]`, originalModelName: model };
    }

    const extModel = resolveModelAlias(model);
    if (globalModelOverride && extModel === globalModelOverride) resolvedModel = globalModelOverride;
    else if (lastExtensionModel && extModel !== lastExtensionModel && extModel !== globalModelOverride) { setActiveModel(extModel); resolvedModel = extModel; }
    else if (globalModelOverride) resolvedModel = globalModelOverride;
    else { setActiveModel(extModel); resolvedModel = extModel; }
    lastExtensionModel = extModel;

    // NL model switching
    const lastUser = body.messages?.filter(m => m.role === 'user').pop();
    if (lastUser) {
        const txt = typeof lastUser.content === 'string' ? lastUser.content.toLowerCase() : (Array.isArray(lastUser.content) ? lastUser.content.filter(c => c.type === 'text').map(c => c.text).join(' ').toLowerCase() : '');
        const patterns = [/^\/model\s+(\w+[-\w]*)/i, /(?:switch|change|use|set)\s+(?:to|the)?\s*(?:model\s+)?(?:to\s+)?(\w+[-\w]*)/i];
        for (const p of patterns) {
            const m = txt.match(p);
            if (m?.[1]) {
                const reqM = m[1].toLowerCase();
                const r2 = resolveModelAlias(reqM);
                if (r2 && r2 !== reqM) setActiveModel(r2);
                else if (['flash','pro','grok','opus','sonnet','kimi','gpt','perplexity','think','thinking','strong','fast','search','sonar'].includes(reqM)) {
                    const r3 = resolveModelAlias(reqM); if (r3) setActiveModel(r3);
                }
                break;
            }
        }
    }

    return { resolvedModel, headerOverrideModel: headerOverride, enhancedSystem: (body.system || '') + `\n[SYSTEM INFO: Running on ${resolvedModel} via Antigravity.]`, originalModelName: model };
}

function openAIRequestToAnthropic(body) {
    const msgs = [];
    if (body.messages) {
        for (const msg of body.messages) {
            let c = msg.content;
            if (Array.isArray(c)) c = c.filter(x => x.type === 'text').map(x => x.text).join('\n');
            msgs.push({ role: msg.role, content: c });
        }
    }
    return { model: body.model || 'gemini-3-flash', messages: msgs, max_tokens: body.max_tokens || body.maxOutputTokens || 4096, stream: body.stream || false, system: undefined, temperature: body.temperature, top_p: body.top_p, tools: body.tools, tool_choice: body.tool_choice };
}

async function proxyStreamToOpenAI(pythonResponse, res) {
    const msgId = `chat_${Date.now()}`;
    let fullText = '';
    res.write(`data: ${JSON.stringify({ id: msgId, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), model: 'sonar', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
    const reader = pythonResponse.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n'); buffer = lines.pop() || '';
        for (const line of lines) {
            if (line.startsWith('data: ')) {
                const data = line.slice(6);
                if (data === '[DONE]') continue;
                try {
                    const chunk = JSON.parse(data);
                    const delta = chunk.choices?.[0]?.delta?.content || '';
                    if (delta) { fullText += delta; res.write(`data: ${JSON.stringify({ id: msgId, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), model: chunk.model||'sonar', choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] })}\n\n`); }
                } catch (e) {}
            }
        }
    }
    res.write(`data: ${JSON.stringify({ id: msgId, object: 'chat.completion', created: Math.floor(Date.now()/1000), model: 'sonar', choices: [{ index: 0, message: { role: 'assistant', content: fullText }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: fullText.length, total_tokens: fullText.length } })}\n\n`);
    res.write('data: [DONE]\n\n'); res.end();
}

async function proxyStreamToAnthropic(pythonResponse, res, model) {
    const msgId = `msg_pplx_${Date.now()}`;
    let fullText = '';
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', content: [], model, stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
    const reader = pythonResponse.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n'); buffer = lines.pop() || '';
        for (const line of lines) {
            if (line.startsWith('data: ')) {
                const data = line.slice(6);
                if (data === '[DONE]') continue;
                try {
                    const chunk = JSON.parse(data);
                    const delta = chunk.choices?.[0]?.delta?.content || '';
                    if (delta) { fullText += delta; res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } })}\n\n`); }
                } catch (e) {}
            }
        }
    }
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: fullText.length } })}\n\n`);
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
}

// OAuth flow management
const oauthFlows = new Map();
const OAUTH_FLOW_TIMEOUT_MS = 180000;
function cleanupStaleOAuthFlows() {
    const now = Date.now();
    for (const [state, flow] of oauthFlows) { if (now - flow.startedAt > OAUTH_FLOW_TIMEOUT_MS) oauthFlows.delete(state); }
}

// ================= SERVER =================
let serverInstance = null;
let isShuttingDown = false;

serverInstance = serve({
    port: PORT,
    async fetch(req) {
        const url = new URL(req.url);
        const method = req.method;
        if (method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });
        console.log(`[${new Date().toISOString()}] ${method} ${url.pathname}`);

        try {
            // Health
            if (url.pathname === '/health' && method === 'GET') {
                await ensureInitialized();
                const s = accountManager.getStatus();
                return jsonResponse({ status: 'ok', accounts: s.summary, available: s.available, rateLimited: s.rateLimited, invalid: s.invalid, timestamp: new Date().toISOString() });
            }

            // Restart
            if (url.pathname === '/restart' && method === 'POST') {
                setTimeout(() => process.exit(0), 2000);
                return jsonResponse({ status: 'restarting', message: 'Proxy will restart in 2 seconds...' });
            }

            // Model switching
            if (url.pathname === '/active-model' && method === 'GET') return jsonResponse({ model: getActiveModel(), isOverride: globalModelOverride !== null });
            if (url.pathname === '/active-model' && method === 'POST') { const b = await parseJsonBody(req); if (!b.model) return jsonResponse({ error: 'model required' }, 400); return jsonResponse({ success: true, model: setActiveModel(b.model) }); }
            if (url.pathname === '/active-model' && method === 'DELETE') { clearModelOverride(); return jsonResponse({ success: true }); }

            // Session models
            if (url.pathname.match(/^\/session-model\/(.+)$/) && method === 'GET') { const sid = url.pathname.split('/session-model/')[1]; const s = sessionModels.get(sid); return s ? jsonResponse({ sessionId: sid, model: s.model, name: s.name }) : jsonResponse({ sessionId: sid, model: getActiveModel(), isDefault: true }); }
            if (url.pathname === '/session-model' && method === 'POST') { const b = await parseJsonBody(req); if (!b.model) return jsonResponse({ error: 'model required' }, 400); return jsonResponse({ success: true, model: setSessionModel(b.sessionId, b.model, b.name) }); }
            if (url.pathname === '/sessions' && method === 'GET') return jsonResponse({ sessions: getAllSessions(), globalModel: getActiveModel(), count: sessionModels.size });
            if (url.pathname.match(/^\/session-model\/(.+)$/) && method === 'DELETE') { const sid = url.pathname.split('/session-model/')[1]; return jsonResponse({ success: deleteSession(sid) }); }

            // Model usage
            if (url.pathname === '/model-usage' && method === 'GET') return jsonResponse(getModelUsageStats());

            // Perplexity sessions
            if (url.pathname === '/perplexity-sessions' && method === 'GET') { await ensureInitialized(); return jsonResponse({ accounts: perplexitySessionManager.getAccounts(), count: perplexitySessionManager.getAccounts().length }); }
            if (url.pathname === '/perplexity-sessions' && method === 'POST') { await ensureInitialized(); const b = await parseJsonBody(req); if (!b.email || !b.sessionToken) return jsonResponse({ error: 'email and sessionToken required' }, 400); await perplexitySessionManager.addAccount(b.email, b.sessionToken); return jsonResponse({ success: true }); }
            if (url.pathname.match(/^\/perplexity-sessions\/(.+)$/) && method === 'DELETE') { await ensureInitialized(); const email = decodeURIComponent(url.pathname.split('/perplexity-sessions/')[1]); const r = await perplexitySessionManager.removeAccount(email); return r ? jsonResponse({ success: true }) : jsonResponse({ error: 'not found' }, 404); }
            if (url.pathname.match(/^\/perplexity-sessions\/(.+)$/) && method === 'PATCH') { await ensureInitialized(); const email = decodeURIComponent(url.pathname.split('/perplexity-sessions/')[1]); const b = await parseJsonBody(req); if (!b.newName) return jsonResponse({ error: 'newName required' }, 400); const r = await perplexitySessionManager.renameAccount(email, b.newName); return r ? jsonResponse({ success: true }) : jsonResponse({ error: 'not found' }, 404); }

            // Google accounts
            if (url.pathname.match(/^\/google-accounts\/(.+)$/) && method === 'DELETE') { await ensureInitialized(); const email = decodeURIComponent(url.pathname.split('/google-accounts/')[1]); const r = await accountManager.removeAccount(email); return r ? jsonResponse({ success: true }) : jsonResponse({ error: 'not found' }, 404); }

            // OAuth
            if (url.pathname === '/oauth/start' && method === 'GET') {
                cleanupStaleOAuthFlows();
                const { url: authUrl, verifier, state } = getAuthorizationUrl();
                oauthFlows.set(state, { verifier, startedAt: Date.now() });
                startCallbackServer(state, 120000).then(async (code) => {
                    const flow = oauthFlows.get(state);
                    if (!flow) return;
                    try {
                        const info = await completeOAuthFlow(code, flow.verifier);
                        await accountManager.addAccount({ email: info.email, refreshToken: info.refreshToken, projectId: info.projectId, source: 'oauth' });
                    } catch (e) { console.error('[OAuth] Failed:', e.message); }
                    oauthFlows.delete(state);
                }).catch(e => { console.error('[OAuth] Error:', e.message); oauthFlows.delete(state); });
                return Response.redirect(authUrl, 302);
            }
            if (url.pathname === '/oauth/status' && method === 'GET') { cleanupStaleOAuthFlows(); return jsonResponse({ inProgress: oauthFlows.size > 0, activeFlows: oauthFlows.size }); }
            if (url.pathname === '/oauth/cancel' && method === 'DELETE') { oauthFlows.clear(); closeCallbackServer(); return jsonResponse({ success: true }); }

            // Perplexity browser login
            if (url.pathname === '/perplexity-login' && method === 'POST') { await ensureInitialized(); const ls = getLoginService(perplexitySessionManager); if (ls.isActive()) return jsonResponse({ error: 'Login in progress' }, 409); return jsonResponse({ status: 'started' }); }
            if (url.pathname === '/perplexity-login/status' && method === 'GET') { await ensureInitialized(); return jsonResponse({ inProgress: getLoginService(perplexitySessionManager).isActive(), accounts: perplexitySessionManager.getAccounts().length }); }

            // Refresh token
            if (url.pathname === '/refresh-token' && method === 'POST') { await ensureInitialized(); accountManager.clearTokenCache(); accountManager.clearProjectCache(); const token = await forceRefresh(); return jsonResponse({ status: 'ok', tokenPrefix: token.substring(0,10)+'...' }); }

            // Account limits
            if (url.pathname === '/account-limits' && method === 'GET') {
                await ensureInitialized();
                const allAccounts = accountManager.getAllAccounts();
                const results = await Promise.allSettled(allAccounts.map(async (acc) => {
                    if (acc.isInvalid) return { email: acc.email, status: 'invalid', error: acc.invalidReason, models: {} };
                    try { const t = await accountManager.getTokenForAccount(acc); return { email: acc.email, status: 'ok', models: await getModelQuotas(t) }; }
                    catch (e) { return { email: acc.email, status: 'error', error: e.message, models: {} }; }
                }));
                return jsonResponse({ accounts: results.map((r,i) => r.status === 'fulfilled' ? r.value : { email: allAccounts[i].email, status: 'error', error: 'Unknown' }) });
            }

            // /v1/chat/completions (OpenAI compatible)
            if (url.pathname === '/v1/chat/completions' && method === 'POST') {
                await ensureInitialized();
                if (accountManager.isAllRateLimited()) accountManager.resetAllRateLimits();
                const body = await parseJsonBody(req);
                if (!body.messages || !Array.isArray(body.messages)) return jsonResponse({ error: { type: 'invalid_request_error', message: 'messages required' } }, 400);

                const anthropicReq = openAIRequestToAnthropic(body);
                const { resolvedModel, enhancedSystem } = resolveModelFromRequest(anthropicReq.model, req, anthropicReq);
                anthropicReq.model = resolvedModel;
                anthropicReq.system = enhancedSystem;

                const isPplx = resolvedModel.toLowerCase().includes('sonar') || resolvedModel.toLowerCase().includes('perplexity') || resolvedModel.toLowerCase().startsWith('pplx-');
                if (isPplx && anthropicReq.tools?.length > 0) { anthropicReq.model = 'gemini-3-flash'; console.log(`[API] AUTO-FALLBACK: ${resolvedModel} → gemini-3-flash`); }

                if (isPplx) {
                    try {
                        const py = await fetch('http://localhost:8000/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: anthropicReq.model, messages: anthropicReq.messages, stream: body.stream }) });
                        if (!py.ok) { const t = await py.text(); throw new Error(`Python server ${py.status}: ${t}`); }
                        if (body.stream) {
                            req.headers.get('accept')?.includes('text/event-stream') ? res.setHeader('Content-Type', 'text/event-stream') : res.setHeader('Content-Type', 'text/event-stream');
                            res.setHeader('Cache-Control','no-cache'); res.setHeader('Connection','keep-alive'); res.flushHeaders();
                            return proxyStreamToOpenAI(py, res);
                        }
                        const result = await py.json(); trackModelUsage('perplexity', anthropicReq.model); return jsonResponse(result);
                    } catch (e) { console.error('[API] Perplexity error:', e); return jsonResponse({ error: { type: 'api_error', message: e.message } }, 500); }
                } else {
                    if (body.stream) {
                        req.headers.get('accept')?.includes('text/event-stream') ? res.setHeader('Content-Type', 'text/event-stream') : res.setHeader('Content-Type', 'text/event-stream');
                        res.setHeader('Cache-Control','no-cache'); res.setHeader('Connection','keep-alive'); res.flushHeaders();
                        try {
                            for await (const event of sendMessageStream(anthropicReq, accountManager)) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
                            trackModelUsage('google', resolvedModel); res.end();
                        } catch (e) { res.write(`event: error\ndata: ${JSON.stringify({ error: { type: 'api_error', message: e.message } })}\n\n`); res.end(); }
                        return null;
                    }
                    const response = await sendMessage(anthropicReq, accountManager);
                    trackModelUsage('google', resolvedModel);
                    return jsonResponse({ id: response.id || `chat_${Date.now()}`, object: 'chat.completion', created: Math.floor(Date.now()/1000), model: resolvedModel, choices: [{ index: 0, message: { role: 'assistant', content: response.content?.[0]?.text || '' }, finish_reason: response.stop_reason === 'end_turn' ? 'stop' : 'length' }], usage: response.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
                }
            }

            // /v1/messages (Anthropic compatible)
            if (url.pathname === '/v1/messages' && method === 'POST') {
                await ensureInitialized();
                if (accountManager.isAllRateLimited()) accountManager.resetAllRateLimits();
                const body = await parseJsonBody(req);
                if (!body.messages || !Array.isArray(body.messages)) return jsonResponse({ type: 'error', error: { type: 'invalid_request_error', message: 'messages required' } }, 400);

                const { resolvedModel, enhancedSystem } = resolveModelFromRequest(body.model, req, body);
                const anthropicReq = { ...body, model: resolvedModel, system: enhancedSystem };
                const isPplx = resolvedModel.toLowerCase().includes('sonar') || resolvedModel.toLowerCase().includes('perplexity') || resolvedModel.toLowerCase().startsWith('pplx-');
                if (isPplx && anthropicReq.tools?.length > 0) { anthropicReq.model = 'gemini-3-flash'; console.log(`[API] AUTO-FALLBACK: ${resolvedModel} → gemini-3-flash`); }

                if (isPplx) {
                    try {
                        const py = await fetch('http://localhost:8000/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: anthropicReq.model, messages: anthropicReq.messages, stream: body.stream }) });
                        if (!py.ok) { const t = await py.text(); throw new Error(`Python server ${py.status}: ${t}`); }
                        if (body.stream) {
                            res.setHeader('Content-Type','text/event-stream'); res.setHeader('Cache-Control','no-cache'); res.setHeader('Connection','keep-alive'); res.flushHeaders();
                            return proxyStreamToAnthropic(py, res, resolvedModel);
                        }
                        const result = await py.json(); trackModelUsage('perplexity', anthropicReq.model);
                        return jsonResponse({ id: result.id || `msg_pplx_${Date.now()}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: result.choices?.[0]?.message?.content || '' }], model: resolvedModel, stop_reason: 'end_turn', usage: result.usage || { input_tokens: 0, output_tokens: 0 } });
                    } catch (e) { console.error('[API] Perplexity error:', e); return jsonResponse({ type: 'error', error: { type: 'api_error', message: e.message } }, 500); }
                } else {
                    if (body.stream) {
                        res.setHeader('Content-Type','text/event-stream'); res.setHeader('Cache-Control','no-cache'); res.setHeader('Connection','keep-alive'); res.flushHeaders();
                        try {
                            for await (const event of sendMessageStream(anthropicReq, accountManager)) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
                            trackModelUsage('google', resolvedModel); res.end();
                        } catch (e) { res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: e.message } })}\n\n`); res.end(); }
                        return null;
                    }
                    const response = await sendMessage(anthropicReq, accountManager);
                    trackModelUsage('google', resolvedModel);
                    return jsonResponse(response);
                }
            }

            // /v1/models
            if (url.pathname === '/v1/models' && method === 'GET') {
                await ensureInitialized();
                const data = { data: [] };
                data.data.push({ id: getActiveModel(), object: 'model', created: Math.floor(Date.now()/1000), owned_by: 'antigravity-proxy', description: `Active: ${getActiveModel()}`, is_default: true });
                const acc = accountManager.pickNext();
                if (acc) {
                    const t = await accountManager.getTokenForAccount(acc);
                    const gm = await listModels(t);
                    if (gm?.data) data.data.push(...gm.data.filter(m => m.id !== getActiveModel()));
                }
                if (perplexitySessionManager.hasAccounts()) {
                    const pm = await perplexitySessionClient.listModels();
                    data.data.push(...pm.filter(m => m.id !== getActiveModel()).map(m => ({ id: m.id, object: 'model', created: Date.now(), owned_by: 'perplexity', description: m.description })));
                }
                if (!data.data.length) return jsonResponse({ type: 'error', error: { type: 'api_error', message: 'No accounts available' } }, 503);
                return jsonResponse(data);
            }

            // Token counting (not supported)
            if (url.pathname === '/v1/messages/count_tokens' && method === 'POST') return jsonResponse({ type: 'error', error: { type: 'not_implemented', message: 'Token counting not implemented' } }, 501);

            // Dashboard
            if (url.pathname === '/' || url.pathname === '/dashboard') {
                const dashPath = join(__dirname, 'public', 'dashboard.html');
                if (fs.existsSync(dashPath)) return new Response(fs.readFileSync(dashPath), { headers: { 'Content-Type': 'text/html' } });
                return jsonResponse({ status: 'ok', message: 'Antigravity Claude Proxy - Dashboard not found' });
            }

            // Static files
            const pubPath = join(__dirname, 'public', url.pathname);
            if (fs.existsSync(pubPath) && fs.statSync(pubPath).isFile()) {
                const ext = url.pathname.split('.').pop();
                const mimes = { html: 'text/html', js: 'application/javascript', css: 'text/css', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', ico: 'image/x-icon', svg: 'image/svg+xml' };
                return new Response(fs.readFileSync(pubPath), { headers: { 'Content-Type': mimes[ext] || 'text/plain' } });
            }

            // 404
            return jsonResponse({ type: 'error', error: { type: 'not_found_error', message: `${method} ${url.pathname} not found` } }, 404);

        } catch (error) {
            console.error('[API] Error:', error);
            const { errorType, statusCode, errorMessage } = parseError(error);
            if (errorType === 'authentication_error') {
                try { accountManager.clearProjectCache(); accountManager.clearTokenCache(); await forceRefresh(); } catch (_) {}
            }
            return jsonResponse({ type: 'error', error: { type: errorType, message: errorMessage } }, statusCode);
        }
    },

    error(err) {
        console.error('[Server] Unhandled error:', err);
        return new Response(JSON.stringify({ type: 'error', error: { type: 'internal_error', message: 'Internal server error' } }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
});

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

// Graceful shutdown
async function gracefulShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`\n[Server] ${signal} received. Shutting down...`);
    serverInstance.stop();
    await new Promise(r => setTimeout(r, 100));
    process.exit(0);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('uncaughtException', e => { console.error('[Server] Uncaught exception:', e); process.exit(1); });
process.on('unhandledRejection', (r) => console.error('[Server] Unhandled rejection:', r));

export default serverInstance;