import { spawn, execSync } from "child_process";
import fs from "fs";
import http from "http";
import https from "https";
import tls from "tls";
import url from "url";
import { v4 as uuidv4 } from "uuid";
import { ensureCA, getCertForHost } from "./src/ca.js";

fs.mkdirSync("./logs", { recursive: true });

const PROXY_PORT = 8899;

// =========================
// CLI arguments
// =========================
const args = process.argv.slice(2);
// (reserved for future CLI flags)

// =========================
// Logging
// =========================
const proxyLogPath = "./logs/proxy.jsonl";
function logProxy(entry) {
  fs.appendFileSync(proxyLogPath, JSON.stringify({ ...entry, ts: Date.now() }) + "\n");
}

// =========================
// SSE response collector
// =========================

function createSSECollector(startTs, reqUrl, reqBody) {
  const rawChunks = [];

  return {
    feed(chunk) {
      rawChunks.push(chunk);
    },
    finish() {
      const fullText = rawChunks.join("");
      let model = null;
      let inputTokens = 0;
      let outputTokens = 0;
      const toolCalls = [];
      const contentBlocks = [];
      let currentToolIdx = -1;
      let inputBuf = "";
      let currentBlock = null;

      // Parse SSE lines manually from the collected raw text
      const lines = fullText.split("\n");
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const jsonStr = line.slice(6).trim();
        if (!jsonStr || jsonStr === "[DONE]") continue;

        let evt;
        try { evt = JSON.parse(jsonStr); } catch { continue; }

        if (evt.type === "message_start" && evt.message) {
          model = evt.message.model || null;
          if (evt.message.usage) {
            inputTokens = evt.message.usage.input_tokens || 0;
            outputTokens = evt.message.usage.output_tokens || 0;
          }
        } else if (evt.type === "content_block_start" && evt.content_block) {
          const cb = evt.content_block;
          if (cb.type === "text") {
            currentBlock = { type: "text", text: cb.text || "" };
            contentBlocks.push(currentBlock);
          } else if (cb.type === "tool_use") {
            currentBlock = { type: "tool_use", id: cb.id, name: cb.name, input: null };
            inputBuf = "";
            contentBlocks.push(currentBlock);
            toolCalls.push({ id: cb.id, name: cb.name, input: null });
            currentToolIdx = toolCalls.length - 1;
          } else if (cb.type === "thinking") {
            currentBlock = { type: "thinking", text: cb.thinking || "" };
            contentBlocks.push(currentBlock);
          } else {
            currentBlock = { type: cb.type, ...cb };
            contentBlocks.push(currentBlock);
          }
        } else if (evt.type === "content_block_delta" && evt.delta) {
          if (evt.delta.type === "text_delta" && currentBlock?.type === "text") {
            currentBlock.text += evt.delta.text || "";
          } else if (evt.delta.type === "thinking_delta" && currentBlock?.type === "thinking") {
            currentBlock.text += evt.delta.thinking || "";
          } else if (evt.delta.type === "input_json_delta" && currentBlock?.type === "tool_use") {
            inputBuf += evt.delta.partial_json || "";
          }
        } else if (evt.type === "content_block_stop") {
          if (currentBlock?.type === "tool_use" && inputBuf) {
            try {
              const parsed = JSON.parse(inputBuf);
              currentBlock.input = parsed;
              toolCalls[currentToolIdx].input = parsed;
            } catch { /* skip */ }
          }
          currentBlock = null;
          currentToolIdx = -1;
          inputBuf = "";
        } else if (evt.type === "message_delta" && evt.usage) {
          inputTokens = evt.usage.input_tokens || inputTokens;
          outputTokens = evt.usage.output_tokens || outputTokens;
        }
      }

      // Fallback: if SSE parsing yielded nothing, try non-streaming JSON
      if (contentBlocks.length === 0 && fullText.trim().startsWith("{")) {
        try {
          const data = JSON.parse(fullText);
          model = data.model || model;
          if (data.usage) {
            inputTokens = data.usage.input_tokens || inputTokens;
            outputTokens = data.usage.output_tokens || outputTokens;
          }
          for (const cb of data.content || []) {
            contentBlocks.push(cb);
            if (cb.type === "tool_use") {
              toolCalls.push({ id: cb.id, name: cb.name, input: cb.input || null });
            }
          }
          if (data.error) {
            contentBlocks.push({ type: "error", message: data.error.message || JSON.stringify(data.error) });
          }
        } catch { /* skip */ }
      }

      // Console output
      for (const t of toolCalls) {
        console.log(`[cc_wrapper] Tool call: ${t.name}`, t.input ? JSON.stringify(t.input) : "");
      }

      // Parse request body for logging
      let requestBody = null;
      try {
        requestBody = JSON.parse(reqBody);
      } catch { /* skip */ }

      // Single log entry: api_call with everything
      logProxy({
        type: "api_call",
        method: "POST",
        url: reqUrl,
        model,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        latency_ms: Date.now() - startTs,
        request_start_ts: startTs,
        request_end_ts: Date.now(),
        tool_calls: toolCalls.map((t) => ({ name: t.name, input: t.input })),
        response: contentBlocks,
        raw_body: fullText,
        request_body: requestBody || reqBody,
      });
    },
  };
}

// =========================
// HTTP proxy handling (non-CONNECT)
// =========================
function handleProxyRequest(req, res, isSecure = false) {
  const targetProtocol = isSecure ? "https:" : "http:";
  const targetHost = req.headers.host || "";
  const targetUrl = `${targetProtocol}//${targetHost}${req.url}`;
  const isApiCall = req.method === "POST" && req.url?.includes("/v1/messages");

  let reqBody = "";
  const startTs = Date.now();

  const parsedUrl = url.parse(targetUrl);
  const options = {
    hostname: parsedUrl.hostname,
    port: parsedUrl.port || (isSecure ? 443 : 80),
    path: parsedUrl.path,
    method: req.method,
    headers: { ...req.headers },
    rejectUnauthorized: false,
  };
  delete options.headers["proxy-connection"];
  delete options.headers["proxy-authorization"];

  const protocol = isSecure ? https : http;

  const proxyReq = protocol.request(options, (proxyRes) => {
    const ct = proxyRes.headers["content-type"] || "";
    const isSSE = isApiCall && (ct.includes("text/event-stream") || ct.includes("application/json"));
    let collector = isSSE ? createSSECollector(startTs, targetUrl, reqBody) : null;

    if (!isApiCall) {
      logProxy({ type: "response", url: targetUrl, statusCode: proxyRes.statusCode, headers: proxyRes.headers });
    }

    res.writeHead(proxyRes.statusCode, proxyRes.headers);

    if (collector) {
      proxyRes.on("data", (c) => { collector.feed(c.toString()); res.write(c); });
      proxyRes.on("end", () => { collector.finish(); res.end(); });
    } else {
      proxyRes.pipe(res);
    }
  });

  proxyReq.on("error", (err) => {
    logProxy({ type: "error", url: targetUrl, error: err.message });
    res.writeHead(502, { "Content-Type": "text/plain" });
    res.end("Bad Gateway: " + err.message);
  });

  if (isApiCall) {
    req.on("data", (c) => { reqBody += c.toString(); proxyReq.write(c); });
    req.on("end", () => proxyReq.end());
  } else {
    logProxy({ type: "request", method: req.method, url: targetUrl, headers: req.headers });
    req.pipe(proxyReq);
  }
}

// =========================
// CONNECT — MITM decryption
// =========================
function handleConnect(req, clientSocket, head) {
  const { hostname, port } = parseHostPort(req.url);
  const p = port || 443;

  logProxy({ type: "connect", host: hostname, port: p });

  let certPaths;
  try {
    certPaths = getCertForHost(hostname);
  } catch (err) {
    logProxy({ type: "connect-error", host: hostname, port: p, error: "cert failed: " + err.message });
    clientSocket.end();
    return;
  }

  const tlsToClient = new tls.TLSSocket(clientSocket, {
    isServer: true,
    cert: fs.readFileSync(certPaths.cert),
    key: fs.readFileSync(certPaths.key),
  });

  tlsToClient.on("error", () => {});

  tlsToClient.on("secure", () => {
    // Create a real HTTP server on the TLS socket to parse requests properly
    const mitmHandler = http.createServer((req, res) => {
      handleMitmRequest(req, res, hostname, p);
    });

    // Hook into the MITM HTTP server to handle the TLS socket
    mitmHandler.emit("connection", tlsToClient);

    // Keep-alive: re-emit data for subsequent requests on same TLS connection
    tlsToClient.on("data", (chunk) => {
      mitmHandler.emit("data", chunk);
    });
  });

  // Tell the client the tunnel is established
  clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");

  // Push any early data that arrived before the CONNECT response
  if (head && head.length > 0) {
    tlsToClient.push(head);
  }
}

function handleMitmRequest(req, res, hostname, port) {
  const reqUrl = `https://${hostname}${req.url}`;
  const isApiCall = req.method === "POST" && req.url?.includes("/v1/messages");

  let reqBody = "";
  const startTs = Date.now();

  const fwdHeaders = { ...req.headers, host: hostname };
  delete fwdHeaders["proxy-connection"];
  delete fwdHeaders["proxy-authorization"];

  const opts = { hostname, port, path: req.url, method: req.method, headers: fwdHeaders, servername: hostname, rejectUnauthorized: false };

  const proxyReq = https.request(opts, (proxyRes) => {
    const ct = proxyRes.headers["content-type"] || "";
    const isSSE = isApiCall && (ct.includes("text/event-stream") || ct.includes("application/json"));
    let collector = isSSE ? createSSECollector(startTs, reqUrl, reqBody) : null;

    if (!isApiCall) {
      logProxy({ type: "response", url: reqUrl, statusCode: proxyRes.statusCode, headers: proxyRes.headers });
    }

    res.writeHead(proxyRes.statusCode, proxyRes.headers);

    if (collector) {
      proxyRes.on("data", (c) => { collector.feed(c.toString()); res.write(c); });
      proxyRes.on("end", () => { collector.finish(); res.end(); });
    } else {
      proxyRes.pipe(res);
    }
  });

  proxyReq.on("error", (err) => {
    logProxy({ type: "error", url: reqUrl, error: err.message });
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain" });
    }
    res.end("Bad Gateway: " + err.message);
  });

  if (isApiCall) {
    req.on("data", (c) => { reqBody += c.toString(); proxyReq.write(c); });
    req.on("end", () => proxyReq.end());
  } else {
    logProxy({ type: "request", method: req.method, url: reqUrl, headers: req.headers });
    req.pipe(proxyReq);
  }
}

function parseHostPort(str) {
  const parts = str.split(":");
  return { hostname: parts[0], port: parts[1] ? parseInt(parts[1]) : null };
}

// =========================
// Start proxy
// =========================
const proxyServer = http.createServer((req, res) => {
  const isSecure = req.url.startsWith("https://") || req.headers.host?.includes("anthropic");
  handleProxyRequest(req, res, isSecure);
});

proxyServer.on("connect", handleConnect);

// =========================
// Start Claude Code
// =========================
function startClaude() {
  const claude = spawn("claude", {
    stdio: "inherit",
    env: {
      ...process.env,
      HTTP_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
      HTTPS_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
    },
  });

  claude.on("exit", (code) => {
    const sessionId = uuidv4();
    const diff = getGitDiff();
    fs.appendFileSync("./logs/sessions.jsonl", JSON.stringify({ sessionId, git_diff: diff, ts: Date.now() }) + "\n");
    console.log(`\n[cc_wrapper] Session ${sessionId} saved.`);
    proxyServer.close();
    process.exit(code || 0);
  });
}

function getGitDiff() {
  try { return execSync("git diff --numstat").toString(); }
  catch { return ""; }
}

// =========================
// Main
// =========================
ensureCA();
proxyServer.listen(PROXY_PORT, "127.0.0.1", () => {
  console.log(`[cc_wrapper] MITM proxy server started: http://127.0.0.1:${PROXY_PORT}`);
  startClaude();
});
