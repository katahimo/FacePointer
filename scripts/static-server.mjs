// dist をそのまま配る静的サーバー（npm start / npm run dev / Tauri の開発モード / E2E テスト）
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
const PORT = Number(process.env.PORT || 3000);
// この PC からだけ開けるようにする（LAN の他の端末には出さない）
const HOST = "127.0.0.1";
const TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".png": "image/png",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ogg": "audio/ogg",
    ".wasm": "application/wasm",
    ".task": "application/octet-stream"
};

// URL のパスから dist の中のファイルを決める。dist の外を指す・壊れた URL は null
function resolveFile(url) {
    let urlPath;
    try {
        urlPath = decodeURIComponent(new URL(url, "http://localhost").pathname);
    } catch {
        return null;
    }
    const filePath = path.join(ROOT, urlPath === "/" ? "index.html" : urlPath);
    const rel = path.relative(ROOT, filePath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return filePath;
}

http.createServer((req, res) => {
    const filePath = resolveFile(req.url);
    if (!filePath) {
        res.writeHead(400).end();
        return;
    }
    fs.readFile(filePath, (error, data) => {
        if (error) {
            res.writeHead(404).end();
            return;
        }
        res.writeHead(200, { "Content-Type": TYPES[path.extname(filePath)] || "application/octet-stream" });
        res.end(data);
    });
}).listen(PORT, HOST, () => console.log(`serving ${ROOT} on http://${HOST}:${PORT}`));
