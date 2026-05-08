# 🚀 Antigravity Proxy Gateway

**Unified AI proxy gateway — Kiro (free Claude) + OmniRoute (smart routing) + Antigravity (Gemini/Cloud Code)**

One endpoint, maximum free-tier coverage. Use Claude Code with free Claude models via Kiro, Gemini via Antigravity, and 40+ providers through OmniRoute's smart routing.

---

## 🏗️ Architecture

```
┌─────────────┐     ┌─────────────────────────────────────────┐
│ Claude Code │────▶│  OmniRoute (port 20128)                  │
│ (any tool)  │     │  Smart routing, fallback, multi-account │
└─────────────┘     └────────────┬────────────────────────────┘
                                 │
         ┌───────────────────────┼───────────────────────┐
         │                       │                       │
    ┌────▼─────┐         ┌──────▼──────┐         ┌──────▼──────┐
    │ Kiro GW  │         │ Antigravity │         │ Free Tier   │
    │ port 8000│         │  port 8080  │         │ Providers   │
    │          │         │             │         │             │
    │FREE      │         │ FREE        │         │ iFlow       │
    │Claude    │         │ Gemini/     │         │ Qwen        │
    │Sonnet 4.5│         │ Claude      │         │ Gemini CLI  │
    │Sonnet 4.6│         │             │         │ (via OR)    │
    │Haiku 4.5 │         │             │         │             │
    └──────────┘         └─────────────┘         └─────────────┘
```

### What Each Component Does

| Component | Purpose | Port | Auth |
|-----------|---------|------|------|
| **OmniRoute** | Smart routing, fallback chains, unified dashboard | 20128 | Dashboard login |
| **Kiro Gateway** | Free Claude models (Sonnet 4.5, Haiku 4.5, Opus 4.6+) | 8000 | Kiro CLI / SSO |
| **Antigravity** | Gemini via Google Cloud Code OAuth | 8080 | OAuth flow |

---

## ✨ Features

- **Free Claude models** via Kiro (Sonnet 4.5 unlimited, Haiku 4.5, Opus 4.6, Sonnet 4)
- **Free Gemini** via Antigravity (Gemini 3 Flash, Pro High, Claude thinking models)
- **Smart fallback** — Auto-switch when one provider hits limits
- **OmniRoute routing** — 40+ providers with smart 4-tier fallback (Subscription → API Key → Cheap → Free)
- **Built-in free providers** — iFlow (8 models), Qwen (3 models), Gemini CLI (180K/month free)
- **Multi-account pooling** — Round-robin across multiple accounts
- **Unified dashboard** — `http://localhost:20128/dashboard` for all providers
- **Claude Code compatible** — Just set `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY`
- **Bun native server** — Fast HTTP server replacing Express

---

## 🚀 Quick Start

### 1. Install

```bash
# Clone
git clone https://github.com/marktantongco/antigravity-proxy-gateway.git
cd antigravity-proxy-gateway

# Install Bun dependencies
bun install
```

### 2. Setup Kiro + OmniRoute

```bash
# Install Kiro Gateway + OmniRoute
bun run setup:kiro

# Start services
bun run start:kiro
```

### 3. Configure Kiro credentials

Edit `/tmp/kiro-gateway/.env` with one of:

```bash
# Option A: kiro-cli (auto-detected if installed)
KIRO_CLI_DB_FILE="$HOME/.local/share/kiro-cli/data.sqlite3"

# Option B: AWS SSO cache from Kiro IDE
KIRO_CREDS_FILE="$HOME/.aws/sso/cache/kiro-auth-token.json"

# Option C: Refresh token directly
REFRESH_TOKEN="your_refresh_token_here"
```

### 4. Configure OmniRoute

Open **http://localhost:20128/dashboard** → login with:
- **Password**: `kiro-omniroute-2026`

Then:
1. Go to **Providers** → add Kiro Gateway
2. Go to **Combos** → create fallback chain (e.g., `kr/claude-sonnet-4-5 → kr/auto`)
3. Go to **Endpoints** → copy your API key

### 5. Use with Claude Code

```bash
export ANTHROPIC_BASE_URL="http://localhost:20128/v1"
export ANTHROPIC_API_KEY="your-omniroute-api-key"
export ANTHROPIC_MODEL="kr/claude-sonnet-4-5"

claude
```

---

## 📡 API Endpoints

### OmniRoute (port 20128) — Main Entry Point

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/chat/completions` | POST | OpenAI compatible |
| `/v1/messages` | POST | Anthropic compatible |
| `/v1/models` | GET | List all available models |
| `/health` | GET | Health check |

### Antigravity (port 8080) — Direct Gemini/Claude

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/chat/completions` | POST | OpenAI compatible |
| `/v1/messages` | POST | Anthropic Messages API |
| `/v1/models` | GET | List models |
| `/health` | GET | Health check |
| `/oauth/start` | GET | Start Google OAuth flow |

### Kiro Gateway (port 8000) — Free Claude Models

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/chat/completions` | POST | OpenAI compatible |
| `/v1/messages` | POST | Anthropic compatible |
| `/v1/models` | GET | List models |
| `/health` | GET | Health check |

---

## 🛠️ Management Scripts

```bash
bun run setup:kiro        # Install Kiro + OmniRoute
bun run start:kiro        # Start Kiro + OmniRoute services
bun run stop:services     # Stop all services
bun run status:services    # Check service status
bun run gateway           # Start Antigravity gateway (port 8080)
bun run health            # Quick health check
```

Or use the setup script directly:

```bash
bash scripts/setup-kiro-omniroute.sh install    # Install
bash scripts/setup-kiro-omniroute.sh start        # Start
bash scripts/setup-kiro-omniroute.sh stop         # Stop
bash scripts/setup-kiro-omniroute.sh status      # Status
bash scripts/setup-kiro-omniroute.sh restart      # Restart
```

---

## 🤖 Available Models

### Via Kiro (Free — unlimited)

| Model | Description |
|-------|-------------|
| `kr/claude-sonnet-4-5` | **Best for coding** — unlimited |
| `kr/claude-sonnet-4-6` | Latest Sonnet version |
| `kr/claude-haiku-4-5` | Fast, lightweight |
| `kr/claude-opus-4-5` | Most capable (may be limited) |
| `kr/auto` | Let Kiro pick the best model |
| `kr/glm-4.7` | Open MoE, 744B params |
| `kr/deepseek-v3.2` | Open MoE, 685B params |
| `kr/qwen3-coder-next` | Open MoE, 80B params |
| `kr/minimax-m2.5` | Enhanced reasoning |

### Via Antigravity (Free — Google Cloud Code OAuth)

| Model | Description |
|-------|-------------|
| `gemini-3-flash` | Fast agentic tasks |
| `gemini-3-pro-high` | Complex coding |
| `claude-sonnet-4-5-thinking` | Claude Sonnet via Google |
| `claude-opus-4-5-thinking` | Claude Opus via Google |
| `sonar` | Perplexity Sonar (web search) |

### Via OmniRoute Free Providers

| Provider | Models | Notes |
|----------|--------|-------|
| iFlow | 8 models | Unlimited |
| Qwen Code | 3 models | Unlimited |
| Gemini CLI | 180K/month free | Google auth required |
| NVIDIA NIM | 1000 free credits | API key required |

---

## 🔧 Model Prefixes in OmniRoute

| Prefix | Provider | Example |
|--------|----------|---------|
| `kr/` | Kiro Gateway | `kr/claude-sonnet-4-5` |
| `gc/` | Gemini CLI (OmniRoute) | `gc/gemini-3-flash` |
| `if/` | iFlow (OmniRoute) | `if/kimi-k2-thinking` |
| `qw/` | Qwen (OmniRoute) | `qw/qwen3-coder-plus` |

---

## 🔐 Security

- All credentials stored locally, never in code
- OmniRoute API keys protect the gateway
- `.env` files gitignored
- Cloudflare Workers deployed separately for edge access

---

## 📁 Project Structure

```
antigravity-proxy-gateway/
├── src/
│   ├── index.js              # Bun gateway entry (port 8080)
│   ├── server.js              # Main HTTP server
│   ├── cloudcode-client.js    # Google Cloud Code API client
│   ├── account-manager.js     # Multi-account load balancing
│   ├── oauth.js               # Google OAuth flow
│   ├── perplexity-*.js         # Perplexity clients
│   └── constants.js           # Config & model aliases
├── scripts/
│   ├── setup-kiro-omniroute.sh # Kiro + OmniRoute setup
│   └── deploy-cf-workers.ts    # Cloudflare Workers deploy
├── /tmp/kiro-gateway/         # Kiro Gateway (Python FastAPI)
├── /tmp/npm-global/           # OmniRoute (npm global)
└── package.json
```

---

## 🌐 References

- **OmniRoute**: https://omniroute.online | `npm install -g omniroute`
- **Kiro Gateway**: https://github.com/jwadow/kiro-gateway
- **Kiro IDE**: https://kiro.dev
- **kiro-cli**: https://kiro.dev/cli/
- **Antigravity**: https://github.com/badrisnarayanan/antigravity-claude-proxy

---

## 📜 License

MIT License