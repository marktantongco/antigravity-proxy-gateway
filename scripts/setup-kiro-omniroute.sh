#!/bin/bash
# ============================================================
# antigravity-proxy-gateway — Kiro + OmniRoute Setup
# ============================================================
# Installs and configures:
#   1. Kiro Gateway (Python FastAPI) → port 8000
#      - Free Claude models via Kiro API (Amazon Q Developer)
#   2. OmniRoute (port 20128)
#      - Smart routing, fallback chains, unified dashboard
#      - Routes TO Kiro Gateway as custom OpenAI endpoint
#
# Flow: Claude Code → OmniRoute (20128) → Kiro Gateway (8000)
#
# Usage:
#   ./scripts/setup-kiro-omniroute.sh
#   ./scripts/setup-kiro-omniroute.sh --start      # auto-start services
#   ./scripts/setup-kiro-omniroute.sh --configure  # configure OmniRoute
#   ./scripts/setup-kiro-omniroute.sh --stop       # stop services
# ============================================================

set -e

KIRO_DIR="/tmp/kiro-gateway"
OMNIROUTERC="/tmp/npm-global/bin/omniroute"
OMNI_DATA_DIR="$HOME/.omniroute"
KIRO_PORT=8000
OMNI_PORT=20128

# Colors
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'

log() { echo -e "${GREEN}[SETUP]${NC} $1"; }
warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
info() { echo -e "${BLUE}[INFO]${NC} $1"; }

# ============================================================
# STEP 1: Verify prerequisites
# ============================================================
check_prereqs() {
    log "Checking prerequisites..."

    # Node.js
    if ! command -v node &>/dev/null; then
        warn "Node.js not found. Install from https://nodejs.org"
        exit 1
    fi
    info "Node.js: $(node --version)"

    # Python
    if ! command -v python3 &>/dev/null; then
        warn "Python3 not found."
        exit 1
    fi
    info "Python: $(python3 --version)"

    # pip
    if ! python3 -c "import pip" 2>/dev/null; then
        warn "pip not found."
        exit 1
    fi

    # OmniRoute
    if [ ! -f "$OMNIROUTERC" ]; then
        warn "OmniRoute not found at $OMNIROUTERC"
        info "Installing OmniRoute..."
        mkdir -p /tmp/npm-global
        npm install -g omniroute --prefix /tmp/npm-global 2>/dev/null || true
    fi
    if [ -f "$OMNIROUTERC" ]; then
        info "OmniRoute: found at $OMNIROUTERC"
        $OMNIROUTERC --version 2>/dev/null || true
    fi

    # Kiro Gateway
    if [ ! -d "$KIRO_DIR" ]; then
        log "Cloning Kiro Gateway..."
        git clone --depth=1 https://github.com/Jwadow/kiro-gateway.git "$KIRO_DIR"
    fi
    info "Kiro Gateway: $KIRO_DIR"
    echo ""
}

# ============================================================
# STEP 2: Install Kiro Gateway dependencies
# ============================================================
install_kiro() {
    log "Installing Kiro Gateway dependencies..."
    cd "$KIRO_DIR"
    pip install fastapi uvicorn httpx python-dotenv pydantic sse-starlette loguru --break-system-packages --ignore-installed typing_extensions 2>/dev/null || true

    # Create .env if not exists
    if [ ! -f "$KIRO_DIR/.env" ]; then
        log "Creating Kiro Gateway .env..."
        cat > "$KIRO_DIR/.env" << 'ENVEOF'
# Kiro Gateway Configuration
# Get your API key by running kiro-cli login or from Kiro IDE

# REQUIRED: Set a password to protect your gateway
# Change this to any secure string you want
PROXY_API_KEY="kiro-local-secret-2026"

# OPTION A: Use kiro-cli credentials (auto-detected)
# KIRO_CLI_DB_FILE="$HOME/.local/share/kiro-cli/data.sqlite3"

# OPTION B: Use AWS SSO cache file
# KIRO_CREDS_FILE="$HOME/.aws/sso/cache/kiro-auth-token.json"

# OPTION C: Use refresh token directly
# REFRESH_TOKEN="your_refresh_token_here"

# Optional: Profile ARN (usually auto-detected)
# PROFILE_ARN="arn:aws:codewhisperer:us-east-1:..."

# Server port
SERVER_PORT=8000

# Logging
LOG_LEVEL=INFO
ENVEOF
        warn "⚠️  Edit $KIRO_DIR/.env with your Kiro credentials!"
        warn "⚠️  Options:"
        warn "   1. kiro-cli login → set KIRO_CLI_DB_FILE"
        warn "   2. AWS SSO cache → set KIRO_CREDS_FILE"
        warn "   3. Refresh token → set REFRESH_TOKEN"
    else
        info "Kiro Gateway .env already exists"
    fi
    echo ""
}

# ============================================================
# STEP 3: Configure OmniRoute with Kiro as provider
# ============================================================
configure_omniroute() {
    log "Configuring OmniRoute..."
    mkdir -p "$OMNI_DATA_DIR"

    # Create OmniRoute .env
    cat > "$OMNI_DATA_DIR/.env" << 'ENVEOF'
# OmniRoute Configuration
# OmniRoute routes requests to Kiro Gateway as a custom endpoint

# Dashboard auth
INITIAL_PASSWORD=kiro-omniroute-2026

# API
PORT=20128
NODE_ENV=production

# Kiro Gateway (upstream)
KIRO_GATEWAY_URL=http://localhost:8000

# Base URL (change for remote access)
NEXT_PUBLIC_BASE_URL=http://localhost:20128
NEXT_PUBLIC_CLOUD_URL=
ENVEOF

    log "OmniRoute data directory: $OMNI_DATA_DIR"
    echo ""
}

# ============================================================
# STEP 4: Start services
# ============================================================
start_services() {
    log "Starting Kiro Gateway on port $KIRO_PORT..."
    cd "$KIRO_DIR"
    python3 main.py --port $KIRO_PORT > /tmp/kiro-gateway.log 2>&1 &
    KIRO_PID=$!
    echo $KIRO_PID > /tmp/kiro-gateway.pid
    info "Kiro Gateway PID: $KIRO_PID"

    sleep 3

    # Check if Kiro started
    if curl -s --max-time 2 http://localhost:$KIRO_PORT/health > /dev/null 2>&1; then
        info "Kiro Gateway: RUNNING"
    else
        warn "Kiro Gateway: FAILED (check /tmp/kiro-gateway.log)"
        warn "   Reason: No Kiro credentials configured yet"
        warn "   Fix: Edit /tmp/kiro-gateway/.env with your kiro-cli or SSO credentials"
    fi

    log "Starting OmniRoute on port $OMNI_PORT..."
    $OMNIROUTERC --port $OMNI_PORT --no-open > /tmp/omniroute.log 2>&1 &
    OMNI_PID=$!
    echo $OMNI_PID > /tmp/omniroute.pid
    info "OmniRoute PID: $OMNI_PID"

    sleep 5

    # Check OmniRoute
    if curl -s --max-time 3 http://localhost:$OMNI_PORT/ > /dev/null 2>&1; then
        info "OmniRoute: RUNNING"
    else
        warn "OmniRoute: FAILED (check /tmp/omniroute.log)"
    fi

    echo ""
    echo -e "${GREEN}╔════════════════════════════════════════════════════════════╗"
    echo -e "║           antigravity-proxy-gateway                  ║"
    echo -e "╠════════════════════════════════════════════════════╣"
    echo -e "║  OmniRoute (Router)  → http://localhost:$OMNI_PORT          ║"
    echo -e "║  Kiro Gateway        → http://localhost:$KIRO_PORT           ║"
    echo -e "╠════════════════════════════════════════════════════╣"
    echo -e "║  OmniRoute Dashboard: http://localhost:$OMNI_PORT/dashboard ║"
    echo -e "║  OmniRoute API:      http://localhost:$OMNI_PORT/v1          ║"
    echo -e "║                                                        ║"
    echo -e "║  OmniRoute Login:    admin / kiro-omniroute-2026          ║"
    echo -e "╚════════════════════════════════════════════════════╝${NC}"
    echo ""
    echo "Next steps:"
    echo "  1. Configure Kiro credentials: nano /tmp/kiro-gateway/.env"
    echo "  2. Restart Kiro: pkill -f 'python3 main.py' && bun run start:kiro"
    echo "  3. Open: http://localhost:$OMNI_PORT/dashboard"
    echo "  4. Add Kiro as provider in OmniRoute dashboard"
    echo ""
    echo "To use with Claude Code:"
    echo "  export ANTHROPIC_BASE_URL=http://localhost:$OMNI_PORT/v1"
    echo "  export ANTHROPIC_API_KEY=your-omniroute-api-key"
    echo "  export ANTHROPIC_MODEL=kr/claude-sonnet-4-5"
    echo ""
}

stop_services() {
    log "Stopping services..."
    [ -f /tmp/kiro-gateway.pid ] && kill $(cat /tmp/kiro-gateway.pid) 2>/dev/null && rm /tmp/kiro-gateway.pid || true
    [ -f /tmp/omniroute.pid ] && kill $(cat /tmp/omniroute.pid) 2>/dev/null && rm /tmp/omniroute.pid || true
    log "Services stopped."
}

# ============================================================
# MAIN
# ============================================================
case "${1:-install}" in
    install|all)
        check_prereqs
        install_kiro
        configure_omniroute
        echo ""
        log "✅ Setup complete!"
        echo ""
        echo "Next steps:"
        echo "  1. Edit $KIRO_DIR/.env with your Kiro credentials"
        echo "  2. ./scripts/setup-kiro-omniroute.sh --start"
        echo "  3. Open http://localhost:$OMNI_PORT/dashboard → Providers → add Kiro"
        echo "  4. Point Claude Code to http://localhost:$OMNI_PORT/v1"
        ;;
    start)
        start_services
        ;;
    stop)
        stop_services
        ;;
    configure)
        check_prereqs
        configure_omniroute
        log "✅ OmniRoute configured!"
        ;;
    restart)
        stop_services
        sleep 1
        start_services
        ;;
    status)
        echo "Service status:"
        [ -f /tmp/kiro-gateway.pid ] && kill -0 $(cat /tmp/kiro-gateway.pid) 2>/dev/null && echo "  Kiro Gateway:  RUNNING (PID $(cat /tmp/kiro-gateway.pid))" || echo "  Kiro Gateway:  STOPPED"
        [ -f /tmp/omniroute.pid ] && kill -0 $(cat /tmp/omniroute.pid) 2>/dev/null && echo "  OmniRoute:     RUNNING (PID $(cat /tmp/omniroute.pid))" || echo "  OmniRoute:     STOPPED"
        curl -s --max-time 2 http://localhost:$KIRO_PORT/health 2>/dev/null | head -1 || echo "  Kiro API:       not reachable"
        curl -s --max-time 2 http://localhost:$OMNI_PORT/health 2>/dev/null | head -1 || echo "  OmniRoute API: not reachable"
        ;;
    help|--help|-h)
        echo "Usage: $0 [command]"
        echo ""
        echo "Commands:"
        echo "  install     (default)  - Install & configure everything"
        echo "  start                  - Start Kiro Gateway + OmniRoute"
        echo "  stop                   - Stop all services"
        echo "  restart                - Restart all services"
        echo "  status                 - Show service status"
        echo "  configure              - Configure OmniRoute only"
        echo ""
        ;;
    *)
        echo "Unknown command: $1"
        echo "Usage: $0 [install|start|stop|restart|status|configure]"
        exit 1
        ;;
esac