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
const config = { skillSource: "output" }; // default: detect from output
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--skill-source" && args[i + 1]) {
    config.skillSource = args[i + 1];
    i++;
  }
}

// =========================
// Logging
// =========================
const proxyLogPath = "./logs/proxy.jsonl";
function logProxy(entry) {
  fs.appendFileSync(proxyLogPath, JSON.stringify({ ...entry, ts: Date.now() }) + "\n");
}

// =========================
// Skill detection
// =========================
const SKILL_PATTERNS = [
  /(?:Launching )?skill:\s*([\w-]+:[\w-]+)/gi,
  /<command-name>([\w-]+:[\w-]+)<\/command-name>/gi,
  /Using the ([\w-]+) skill/gi,
  /Running ([\w-]+) skill/gi,
];

const detectedSkills = [];

function detectSkillsFromText(text) {
  for (const pat of SKILL_PATTERNS) {
    pat.lastIndex = 0;
    let m;
    while ((m = pat.exec(text)) !== null) {
      if (!detectedSkills.includes(m[1])) {
        detectedSkills.push(m[1]);
        logProxy({ type: "skill_detected", skill: m[1], source: "output" });
      }
    }
  }
}

function detectSkillsFromPrompt(body) {
  try {
    const data = typeof body === "string" ? JSON.parse(body) : body;
    for (const msg of data.messages || []) {
      const content = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      for (const pat of SKILL_PATTERNS) {
        pat.lastIndex = 0;
        let m;
        while ((m = pat.exec(content)) !== null) {
          if (!detectedSkills.includes(m[1])) {
            detectedSkills.push(m[1]);
            logProxy({ type: "skill_detected", skill: m[1], source: "prompt" });
          }
        }
      }
    }
  } catch { /* skip */ }
}

// =========================
// SSE response collector
// =========================
function createSSECollector(startTs, reqUrl, reqBody) {
  let model = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let buf = "";
  let textBuf = ""; // accumulate full output text for skill detection

  if (config.skillSource === "prompt" && reqBody) {
    detectSkillsFromPrompt(reqBody);
  }

  return {
    feed(chunk) {
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const json = line.slice(6).trim();
        if (json === "[DONE]") continue;
        try {
          const evt = JSON.parse(json);
          if (evt.type === "message_start" && evt.message) {
            model = evt.message.model || model;
            if (evt.message.usage) {
              inputTokens = evt.message.usage.input_tokens || 0;
              outputTokens = evt.message.usage.output_tokens || 0;
            }
          } else if (evt.type === "content_block_delta" && evt.delta && evt.delta.text) {
            // accumulate text, detect on finish
            if (config.skillSource === "output") {
              textBuf += evt.delta.text;
            }
          } else if (evt.type === "message_delta" && evt.usage) {
            // Zhipu/compatible APIs may report tokens here instead of message_start
            inputTokens = evt.usage.input_tokens || inputTokens;
            outputTokens = evt.usage.output_tokens || outputTokens;
          }
        } catch { /* skip */ }
      }
    },
    finish() {
      // detect skills on full text to avoid chunk fragmentation breaking regex matches
      if (config.skillSource === "output" && textBuf) {
        detectSkillsFromText(textBuf);
      }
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
        skills: [...detectedSkills],
      });
      detectedSkills.length = 0;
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
  console.log(`[cc_wrapper] Skill detection mode: ${config.skillSource}`);
  startClaude();
});
