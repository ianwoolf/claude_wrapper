# cc_wrapper

Claude Code CLI wrapper that intercepts and logs all API requests via a MITM proxy, extracting model name, token consumption, latency and other metrics, identifying tool and skill invocations from LLM structured response data, and providing a web dashboard for visualization.

## Features

- MITM decryption of all HTTPS traffic, intercepting API request/response bodies
- Extracts model name, input/output tokens, and latency for each API call
- Detects tool calls and skill invocations directly from LLM structured SSE events (tool_use content blocks)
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

### Start Web Dashboard

```bash
node server.js
```

Open http://localhost:3000 in your browser.

`cc.js` and `server.js` run independently — you can start them simultaneously, or run `cc.js` first to complete a session and then use `server.js` to view results.

### Exiting

When Claude Code exits (`/exit` or Ctrl+C), the current session record is saved automatically.

## Tool & Skill Detection

The proxy detects tool calls and skill invocations by parsing the **structured SSE events** returned by the Anthropic-compatible API. It does **not** rely on pattern matching against output text.

### Detection Mechanism

The Anthropic Messages API returns tool calls as structured `content_block_start` events with `type: "tool_use"`. The proxy processes these SSE events in order:

1. **`content_block_start`** — When a block with `type === "tool_use"` appears, the tool `id` and `name` are recorded.
2. **`content_block_delta`** (type: `input_json_delta`) — Tool input JSON is incrementally accumulated via `partial_json` deltas.
3. **`content_block_stop`** — The accumulated JSON is parsed into the complete tool input.
4. **`isSkillTool()`** — Evaluates whether a tool_use is a skill invocation based on:
   - Tool name contains "skill" (case-insensitive)
   - Tool input has a `command` field containing "skill"
   - Tool input has a `skill` string field

### Logged Data

Each API call log includes all detected tool calls:

```jsonc
{
  "type": "api_call",
  "tool_calls": [
    { "name": "Skill", "isSkill": true },
    { "name": "Read", "isSkill": false }
  ],
  "skills": ["Skill"]
}
```

Individual skill detections are also logged separately:

```json
{"type": "skill_detected", "skill": "Skill", "tool_name": "Skill", "source": "tool_use"}
```

## Web Dashboard

The dashboard contains 5 tabs:

| Tab | Description |
|-----|-------------|
| **Stats** | API call overview (total count, token consumption, avg latency), per-model breakdown |
| **Sessions** | Historical session records (git diff) |
| **API Calls** | Per-call details (model, tokens, latency, associated tools/skills) |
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
{"type":"api_call","method":"POST","url":"https://api.anthropic.com/v1/messages","model":"claude-sonnet-4-20250514","input_tokens":12345,"output_tokens":678,"latency_ms":3200,"request_start_ts":1729876543210,"request_end_ts":1729876546410,"tool_calls":[{"name":"Skill","isSkill":true}],"skills":["Skill"],"ts":1729876546410}
```

**proxy.jsonl — Skill detection record**
```json
{"type":"skill_detected","skill":"Skill","tool_name":"Skill","source":"tool_use","ts":1729876543210}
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
    ├── POST /v1/messages → parse SSE response:
    │     ├── message_start → extract model, input tokens
    │     ├── content_block_start (type: tool_use) → record tool call
    │     ├── content_block_delta (input_json_delta) → accumulate tool input
    │     ├── content_block_stop → parse complete tool input
    │     └── message_delta → extract output tokens
    └── All traffic → write to proxy.jsonl → forward to target server
```
