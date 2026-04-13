# cc_wrapper

Claude Code CLI wrapper that intercepts and logs all API requests via a MITM proxy, extracting model name, token consumption, latency and other metrics, identifying skill invocations, and providing a web dashboard for visualization.

## Features

- MITM decryption of all HTTPS traffic, intercepting API request/response bodies
- Extracts model name, input/output tokens, and latency for each API call
- Detects skill invocations from Claude Code output or API body (supports all namespaces)
- Web dashboard: overview stats, per-model breakdown, API call timeline, skill list
- Records git diffs produced by sessions

## Prerequisites

- Node.js >= 18
- OpenSSL (system bundled)
- Claude Code CLI (`claude` command available)

## Installation

```bash
npm install
```

## Usage

### Start Claude Code (with MITM proxy)

```bash
node cc.js
```

On startup it will:
1. Generate a CA certificate under `~/.cc_wrapper/` (first time only)
2. Start the MITM proxy server (`127.0.0.1:8899`)
3. Launch Claude Code with all HTTP/HTTPS traffic routed through the proxy for decryption and analysis
4. Enter the normal Claude Code interactive interface

## Command-line Arguments

```bash
node cc.js [options]
```

| Argument | Description |
|----------|-------------|
| `--skill-source <mode>` | Skill detection mode (default: `output`) |

### Skill Detection Modes

| Mode | Description |
|------|-------------|
| `output` | Detect skill invocations from Claude Code terminal output (default) |
| `prompt` | Detect skill invocations from API request body |

**Usage examples:**

```bash
# Default mode: detect from output
node cc.js

# Detect from prompt
node cc.js --skill-source prompt
```

**Detection mechanism:**

- **output mode**: Parses SSE response stream in real time, matching patterns like `<command-name>skill:name</command-name>`
- **prompt mode**: Parses messages in API request body, looking for skill invocation markers

**Supported skill formats:**

- `skill: author:skill-name`
- `<command-name>author:skill-name</command-name>`
- `Using the author:skill-name skill`

### Start Web Dashboard

```bash
node server.js
```

Open http://localhost:3000 in your browser.

`cc.js` and `server.js` run independently — you can start them simultaneously, or run `cc.js` first to complete a session and then use `server.js` to view results.

### Exiting

When Claude Code exits (`/exit` or Ctrl+C), the current session record is saved automatically.

## Web Dashboard

The dashboard contains 5 tabs:

| Tab | Description |
|-----|-------------|
| **Stats** | API call overview (total count, token consumption, avg latency), per-model breakdown |
| **Sessions** | Historical session records (git diff) |
| **API Calls** | Per-call details (model, tokens, latency, associated skills) |
| **Skills** | Detected skill invocation list |
| **Proxy Log** | Raw proxy logs (connections, requests, responses) |

### API Endpoints

| Path | Description |
|------|-------------|
| `GET /api/stats` | Aggregated statistics (total tokens, per-model breakdown, avg latency) |
| `GET /api/calls?limit=50&offset=0` | API call list (paginated) |
| `GET /api/skills` | Skill invocation records |
| `GET /api/sessions` | Session records |
| `GET /api/proxy` | Raw proxy logs |

## Log Files

| File | Description |
|------|-------------|
| `logs/proxy.jsonl` | Proxy logs (connect, request, response, api_call, skill_detected) |
| `logs/sessions.jsonl` | Session records (sessionId, git_diff) |

### Log Format Examples

**proxy.jsonl — API call record**
```json
{"type":"api_call","method":"POST","url":"https://api.anthropic.com/v1/messages","model":"claude-sonnet-4-20250514","input_tokens":12345,"output_tokens":678,"latency_ms":3200,"request_start_ts":1729876543210,"request_end_ts":1729876546410,"skills":["superpowers:brainstorming"],"ts":1729876546410}
```

**proxy.jsonl — Skill detection record**
```json
{"type":"skill_detected","skill":"superpowers:brainstorming","source":"output","ts":1729876543210}
```

## Certificates

CA certificates are stored in `~/.cc_wrapper/`:

```
~/.cc_wrapper/
├── ca.crt          # Root CA certificate
├── ca.key          # Root CA private key
├── ca.srl          # Serial number file
└── certs/          # Dynamically generated per-domain certificates
    └── api.anthropic.com/
        ├── host.crt
        └── host.key
```

No need to manually trust the CA certificate. Claude Code skips TLS verification via the `NODE_TLS_REJECT_UNAUTHORIZED=0` environment variable.

## Project Structure

```
cc_wrapper/
├── cc.js              # MITM proxy + Claude Code launcher
├── src/
│   └── ca.js          # CA certificate management (generate/reuse/domain certs)
├── server.js          # Web API server
├── web/
│   └── index.html     # Web dashboard
├── logs/              # Log directory
│   ├── proxy.jsonl
│   └── sessions.jsonl
└── package.json
```

## How It Works

```
Claude Code
    ↓ HTTP_PROXY / HTTPS_PROXY
MITM Proxy (127.0.0.1:8899)
    ├── HTTP requests → intercept body directly
    ├── HTTPS CONNECT → dynamically generate domain certificate → TLS decryption → intercept body
    ├── POST /v1/messages → parse SSE response, extract model, tokens, latency
    └── All traffic → write to proxy.jsonl → forward to target server

Claude Code stdout/stderr
    └── Real-time skill pattern matching → write to proxy.jsonl
```
