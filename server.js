import http from "http";
import fs from "fs";
import path from "path";

const PORT = 3000;
const SESSIONS_FILE = "./logs/sessions.jsonl";
const PROXY_LOG_FILE = "./logs/proxy.jsonl";

const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
};

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// Parse query params
function parseQuery(urlStr) {
  const q = {};
  const idx = urlStr.indexOf("?");
  if (idx === -1) return q;
  for (const pair of urlStr.slice(idx + 1).split("&")) {
    const [k, v] = pair.split("=");
    q[decodeURIComponent(k)] = decodeURIComponent(v || "");
  }
  return q;
}

const server = http.createServer((req, res) => {
  const pathname = req.url.split("?")[0];

  // API: session list
  if (pathname === "/api/sessions") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(readJsonl(SESSIONS_FILE)));
    return;
  }

  // API: proxy logs
  if (pathname === "/api/proxy") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(readJsonl(PROXY_LOG_FILE)));
    return;
  }

  // API: aggregated statistics
  if (pathname === "/api/stats") {
    const entries = readJsonl(PROXY_LOG_FILE);
    const apiCalls = entries.filter((e) => e.type === "api_call");

    const stats = {
      total_calls: apiCalls.length,
      total_input_tokens: apiCalls.reduce((s, e) => s + (e.input_tokens || 0), 0),
      total_output_tokens: apiCalls.reduce((s, e) => s + (e.output_tokens || 0), 0),
      avg_latency_ms:
        apiCalls.length > 0
          ? Math.round(apiCalls.reduce((s, e) => s + (e.latency_ms || 0), 0) / apiCalls.length)
          : 0,
      by_model: {},
    };

    for (const call of apiCalls) {
      const model = call.model || "unknown";
      if (!stats.by_model[model]) {
        stats.by_model[model] = { count: 0, input_tokens: 0, output_tokens: 0, avg_latency_ms: 0, total_latency: 0 };
      }
      const m = stats.by_model[model];
      m.count++;
      m.input_tokens += call.input_tokens || 0;
      m.output_tokens += call.output_tokens || 0;
      m.total_latency += call.latency_ms || 0;
    }

    for (const m of Object.values(stats.by_model)) {
      m.avg_latency_ms = m.count > 0 ? Math.round(m.total_latency / m.count) : 0;
      delete m.total_latency;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(stats));
    return;
  }

  // API: API call list (paginated)
  if (pathname === "/api/calls") {
    const entries = readJsonl(PROXY_LOG_FILE);
    const apiCalls = entries.filter((e) => e.type === "api_call").reverse();

    const query = parseQuery(req.url);
    const limit = parseInt(query.limit) || 50;
    const offset = parseInt(query.offset) || 0;
    const page = apiCalls.slice(offset, offset + limit);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ total: apiCalls.length, offset, limit, data: page }));
    return;
  }

  // API: skill call records
  if (pathname === "/api/skills") {
    const entries = readJsonl(PROXY_LOG_FILE);
    const skills = entries.filter((e) => e.type === "skill_detected").reverse();

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(skills));
    return;
  }

  // Static files
  let filePath = pathname === "/" ? "/index.html" : pathname;
  const fullPath = path.join("./web", filePath);

  if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    const ext = path.extname(fullPath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "text/plain" });
    fs.createReadStream(fullPath).pipe(res);
    return;
  }

  res.writeHead(404);
  res.end("Not Found");
});

server.listen(PORT, () => {
  console.log(`[cc_wrapper] Web dashboard: http://localhost:${PORT}`);
});
