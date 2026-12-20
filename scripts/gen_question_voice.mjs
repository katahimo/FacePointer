#!/usr/bin/env node
// 質問モードの文（既定の質問文と答え）を Vertex AI の Gemini TTS で音声にし、
// Ogg Opus に圧縮して dist/media/voice/ に置く。アプリはこの音声を合成より先に使う（dist/js/speech/bundled-voice.js）。
// 合成と圧縮は分けてある。合成した元の音声（24 kHz の PCM）は outputs/question-voice/raw/ に残すので、
// 認証情報が使えなくなった後でも、圧縮の設定を変えて作り直せる。
//
//   node scripts/gen_question_voice.mjs list                         対象の文を表示する（API を呼ばない）
//   node scripts/gen_question_voice.mjs synth --credentials sa.json  まだ合成していない文を合成する
//   node scripts/gen_question_voice.mjs encode                       合成済みの音声を圧縮し、一覧（index.json）を書く
//
// オプション:
//   --credentials <file>  サービスアカウントの JSON（省略時は環境変数 GOOGLE_APPLICATION_CREDENTIALS）
//   --model <id>          TTS モデル（既定 gemini-2.5-pro-tts）
//   --voice <name>        話者（既定 Zephyr。アプリの Gemini TTS の既定と同じ）
//   --style <text>        口調の指示（既定はアプリの DEFAULT_GEMINI_STYLE）
//   --bitrate <bps>       Opus のビットレート（既定 32000）
//   --concurrency <n>     同時に送る合成の数（既定 4。回数制限（429）が続くときは 1 にする）
//   --force               合成済みでも合成し直す
//   encode は Chrome の WebCodecs で Opus に符号化する。ブラウザのプロファイルは環境変数 BROWSER_PROFILE_DIR
//   （既定 outputs/question-voice/browser-profile）。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_DIR = path.join(ROOT, "dist", "js");
const OUT_DIR = path.join(ROOT, "dist", "media", "voice");
const INDEX_FILE = path.join(OUT_DIR, "index.json");
const WORK_DIR = path.join(ROOT, "outputs", "question-voice");
const RAW_DIR = path.join(WORK_DIR, "raw");

const DEFAULTS = { model: "gemini-2.5-pro-tts", voice: "Zephyr", bitrate: 32000 };
const SAMPLE_RATE = 24000;
const CONCURRENCY = 4;
// 1分あたりの回数制限は待てば戻る。最長 60 秒ずつ待って、10 分ほどはあきらめない
const MAX_RETRIES = 14;

function parseArgs(argv) {
    const args = { command: argv[0], force: false };
    for (let i = 1; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--force") args.force = true;
        else if (a.startsWith("--")) args[a.slice(2)] = argv[++i];
        else throw new Error(`unknown argument: ${a}`);
    }
    return args;
}

// アプリのモジュールはブラウザ用。DOM と localStorage を空のものに差し替えて読み込む
// （対象の文はアプリの getPresetQuestionPhrases で決める）
async function loadAppModules() {
    const stub = () => new Proxy(function () {}, {
        get: (_, key) => (key === Symbol.toPrimitive ? () => "" : key === "then" ? undefined : stub()),
        apply: () => stub(),
        construct: () => stub()
    });
    const memory = new Map();
    globalThis.localStorage = { getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: k => memory.delete(k) };
    globalThis.document = stub();
    globalThis.window = globalThis;
    const question = await import(pathToFileURL(path.join(APP_DIR, "question", "model.js")).href);
    const tts = await import(pathToFileURL(path.join(APP_DIR, "speech", "tts.js")).href);
    return { question, tts };
}

function sha(text, length) {
    return crypto.createHash("sha256").update(text).digest("hex").slice(0, length);
}

// 配布する音声のファイル名は文だけで決める（声を変えて作り直しても、アプリ側の参照は一覧で引く）
function voiceFileName(text) {
    return `${sha(text, 12)}.ogg`;
}

function rawFile(settings, text) {
    return path.join(RAW_DIR, settings.model, settings.voice, `${sha(`${settings.style}\n${text}`, 16)}.pcm`);
}

async function getAccessToken(credentialsFile) {
    const sa = JSON.parse(fs.readFileSync(credentialsFile, "utf8"));
    const b64 = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: sa.client_email, scope: "https://www.googleapis.com/auth/cloud-platform", aud: sa.token_uri, iat: now, exp: now + 3600 };
    const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64(claims)}`;
    const assertion = `${unsigned}.${crypto.sign("RSA-SHA256", Buffer.from(unsigned), sa.private_key).toString("base64url")}`;
    const response = await fetch(sa.token_uri, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion })
    });
    const data = await response.json();
    if (!data.access_token) throw new Error(`token request failed: ${data.error} ${data.error_description || ""}`);
    return { token: data.access_token, projectId: sa.project_id };
}

// Gemini TTS（Vertex AI）。口調はアプリの requestGeminiTts と同じ「口調:\n文」の形で渡す。返り値は 16 bit の PCM
async function synthesize(auth, settings, text) {
    const url = `https://aiplatform.googleapis.com/v1/projects/${auth.projectId}/locations/global/publishers/google/models/${settings.model}:generateContent`;
    const body = {
        contents: [{ role: "user", parts: [{ text: settings.style ? `${settings.style}:\n${text}` : text }] }],
        generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: settings.voice } } }
        }
    };
    for (let attempt = 0; ; attempt++) {
        const response = await fetch(url, {
            method: "POST",
            headers: { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json", "x-goog-user-project": auth.projectId },
            body: JSON.stringify(body)
        });
        if (response.ok) {
            const data = await response.json();
            const part = (data.candidates?.[0]?.content?.parts || []).find(p => p.inlineData?.data);
            // 安全フィルターで止められた文は、やり直しても同じ結果になる（gemini-3.1-flash-tts-preview は「ゆっくり話してください。」を止める）
            const blocked = data.promptFeedback?.blockReason;
            if (blocked) throw new Error(`blocked (${blocked}) for "${text}"`);
            // 音声でなく文字で返すことがまれにある。同じ頼み方でやり直すと音声になる
            if (!part) {
                if (attempt >= MAX_RETRIES) throw new Error(`no audio for "${text}"`);
                continue;
            }
            const rate = Number.parseInt((part.inlineData.mimeType.match(/rate=(\d+)/) || [])[1], 10);
            if (rate !== SAMPLE_RATE) throw new Error(`unexpected audio format ${part.inlineData.mimeType}`);
            return Buffer.from(part.inlineData.data, "base64");
        }
        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt >= MAX_RETRIES) throw new Error(`TTS ${response.status} for "${text}": ${(await response.text()).slice(0, 300)}`);
        await new Promise(r => setTimeout(r, Math.min(60000, 2000 * 2 ** attempt)));
    }
}

async function runSynth(phrases, settings, args) {
    const credentials = args.credentials || process.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (!credentials) throw new Error("--credentials or GOOGLE_APPLICATION_CREDENTIALS is required");
    const todo = phrases.filter(text => args.force || !fs.existsSync(rawFile(settings, text)));
    console.log(`${settings.model} / ${settings.voice}: ${todo.length} of ${phrases.length} phrases to synthesize`);
    if (todo.length === 0) return;
    const auth = await getAccessToken(credentials);
    let done = 0;
    const queue = [...todo];
    // 1文が失敗しても残りは作り、最後にまとめて知らせる
    const failures = [];
    const worker = async () => {
        for (let text = queue.shift(); text !== undefined; text = queue.shift()) {
            let pcm;
            try {
                pcm = await synthesize(auth, settings, text);
            } catch (error) {
                failures.push(error.message);
                console.error(error.message);
                continue;
            }
            const file = rawFile(settings, text);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            // 書きかけのファイルを合成済みと見なさないよう、書き終えてから名前を付ける
            fs.writeFileSync(`${file}.tmp`, pcm);
            fs.renameSync(`${file}.tmp`, file);
            done++;
            console.log(`[${done}/${todo.length}] ${(pcm.length / 2 / SAMPLE_RATE).toFixed(2)}s ${text}`);
        }
    };
    await Promise.all(Array.from({ length: Number(args.concurrency || CONCURRENCY) }, worker));
    if (failures.length > 0) throw new Error(`${failures.length} phrases failed:\n${failures.join("\n")}`);
}

// --- 圧縮 ---------------------------------------------------------------

// 前後の無音を詰め、音量をそろえる（文ごとの音量差をなくす）。PCM は 16 bit・モノラル
const SILENCE_THRESHOLD = 0.01;
const EDGE_PAD_SECONDS = 0.06;
const TARGET_RMS = 0.1;
const PEAK_LIMIT = 0.89;

export function prepareSamples(pcm) {
    const samples = new Float32Array(pcm.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
    const pad = Math.round(EDGE_PAD_SECONDS * SAMPLE_RATE);
    let start = samples.findIndex(v => Math.abs(v) > SILENCE_THRESHOLD);
    if (start < 0) throw new Error("silent audio");
    let end = samples.length - 1;
    while (end > start && Math.abs(samples[end]) <= SILENCE_THRESHOLD) end--;
    start = Math.max(0, start - pad);
    end = Math.min(samples.length, end + 1 + pad);
    const trimmed = samples.slice(start, end);
    let sumSquares = 0;
    let peak = 0;
    for (const v of trimmed) {
        sumSquares += v * v;
        peak = Math.max(peak, Math.abs(v));
    }
    const gain = Math.min(TARGET_RMS / Math.sqrt(sumSquares / trimmed.length), PEAK_LIMIT / peak);
    for (let i = 0; i < trimmed.length; i++) trimmed[i] *= gain;
    return trimmed;
}

// Ogg のページ（RFC 3533）。CRC は多項式 0x04c11db7・初期値 0・反転なし
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n << 24;
    for (let k = 0; k < 8; k++) c = (c & 0x80000000) ? (c << 1) ^ 0x04c11db7 : c << 1;
    return c >>> 0;
});

function oggCrc(buffer) {
    let crc = 0;
    for (const byte of buffer) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
    return crc;
}

function oggPage({ packets, granule, serial, sequence, headerType }) {
    const lacing = [];
    packets.forEach((p) => {
        for (let n = p.length; ; n -= 255) {
            lacing.push(Math.min(n, 255));
            if (n < 255) break;
        }
    });
    if (lacing.length > 255) throw new Error("ogg page too large");
    const header = Buffer.alloc(27 + lacing.length);
    header.write("OggS", 0, "ascii");
    header.writeUInt8(0, 4);
    header.writeUInt8(headerType, 5);
    header.writeBigInt64LE(BigInt(granule), 6);
    header.writeUInt32LE(serial, 14);
    header.writeUInt32LE(sequence, 18);
    header.writeUInt8(lacing.length, 26);
    Buffer.from(lacing).copy(header, 27);
    const page = Buffer.concat([header, ...packets]);
    page.writeUInt32LE(oggCrc(page), 22);
    return page;
}

// Ogg Opus（RFC 7845）。granule は 48 kHz の標本数で数え、末尾は実際の長さで切る
const OPUS_PRE_SKIP = 312;

export function muxOggOpus(packets, { inputSampleRate, sampleCount, frameSamples48k, serial }) {
    const head = Buffer.alloc(19);
    head.write("OpusHead", 0, "ascii");
    head.writeUInt8(1, 8);
    head.writeUInt8(1, 9);
    head.writeUInt16LE(OPUS_PRE_SKIP, 10);
    head.writeUInt32LE(inputSampleRate, 12);
    head.writeInt16LE(0, 16);
    head.writeUInt8(0, 18);
    const vendor = Buffer.from("FacePointer");
    const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
    tags.write("OpusTags", 0, "ascii");
    tags.writeUInt32LE(vendor.length, 8);
    vendor.copy(tags, 12);
    tags.writeUInt32LE(0, 12 + vendor.length);

    const pages = [
        oggPage({ packets: [head], granule: 0, serial, sequence: 0, headerType: 0x02 }),
        oggPage({ packets: [tags], granule: 0, serial, sequence: 1, headerType: 0 })
    ];
    const endGranule = OPUS_PRE_SKIP + Math.round(sampleCount * 48000 / inputSampleRate);
    // 1ページに約 1 秒分（50 パケット）ずつ入れる
    const PACKETS_PER_PAGE = 50;
    let granule = OPUS_PRE_SKIP;
    for (let i = 0; i < packets.length; i += PACKETS_PER_PAGE) {
        const chunk = packets.slice(i, i + PACKETS_PER_PAGE);
        granule += chunk.length * frameSamples48k;
        const last = i + PACKETS_PER_PAGE >= packets.length;
        pages.push(oggPage({
            packets: chunk,
            granule: last ? endGranule : Math.min(granule, endGranule),
            serial,
            sequence: pages.length,
            headerType: last ? 0x04 : 0
        }));
    }
    return Buffer.concat(pages);
}

// ブラウザ側: Float32 の標本を WebCodecs の AudioEncoder で Opus のパケットにする
// WebCodecs は安全なコンテキスト（https）でだけ使える。通信せず、空のページを https の URL で返す
export async function openSecurePage(page) {
    const url = "https://encoder.invalid/";
    await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>encoder</title>" }));
    await page.goto(url);
}

export async function encodeInBrowser(page, samples, bitrate) {
    const result = await page.evaluate(async ({ data, sampleRate, bitrate }) => {
        const pcm = new Float32Array(data);
        const packets = [];
        let error = null;
        const encoder = new AudioEncoder({
            output: (chunk) => {
                const bytes = new Uint8Array(chunk.byteLength);
                chunk.copyTo(bytes);
                packets.push(Array.from(bytes));
            },
            error: (e) => { error = String(e); }
        });
        encoder.configure({
            codec: "opus", sampleRate, numberOfChannels: 1, bitrate, bitrateMode: "variable",
            opus: { frameDuration: 20000, complexity: 10, application: "audio", signal: "voice" }
        });
        // 先頭の遅延（pre-skip）の分だけ末尾が欠けないよう、無音を足して最後まで出させる
        const tail = new Float32Array(Math.round(sampleRate * 0.04));
        const all = new Float32Array(pcm.length + tail.length);
        all.set(pcm);
        encoder.encode(new AudioData({ format: "f32", sampleRate, numberOfFrames: all.length, numberOfChannels: 1, timestamp: 0, data: all }));
        await encoder.flush();
        encoder.close();
        return { packets, error };
    }, { data: Array.from(samples), sampleRate: SAMPLE_RATE, bitrate });
    if (result.error) throw new Error(result.error);
    return result.packets.map(p => Buffer.from(p));
}

// 作った Ogg Opus をブラウザで読み戻し、長さが元の音声とそろうか確かめる（容れ物の作りの誤りを見つける）
export async function decodedSeconds(page, ogg) {
    return page.evaluate(async (bytes) => {
        const context = new OfflineAudioContext(1, 1, 48000);
        const buffer = await context.decodeAudioData(new Uint8Array(bytes).buffer);
        return buffer.duration;
    }, Array.from(ogg));
}

async function runEncode(phrases, settings, args) {
    const missing = phrases.filter(text => !fs.existsSync(rawFile(settings, text)));
    if (missing.length > 0) throw new Error(`${missing.length} phrases are not synthesized yet (run synth first): ${missing.slice(0, 3).join(" / ")}`);
    const bitrate = Number(args.bitrate || DEFAULTS.bitrate);
    const { chromium } = await import("@playwright/test");
    const profile = process.env.BROWSER_PROFILE_DIR || path.join(WORK_DIR, "browser-profile");
    const context = await chromium.launchPersistentContext(profile, { channel: "chrome", headless: true });
    try {
        const page = context.pages()[0] || await context.newPage();
        await openSecurePage(page);
        if (!await page.evaluate(() => typeof AudioEncoder === "function")) throw new Error("WebCodecs AudioEncoder is not available");
        fs.mkdirSync(OUT_DIR, { recursive: true });
        const files = {};
        let total = 0;
        for (const text of phrases) {
            const samples = prepareSamples(fs.readFileSync(rawFile(settings, text)));
            const packets = await encodeInBrowser(page, samples, bitrate);
            const name = voiceFileName(text);
            const ogg = muxOggOpus(packets, {
                inputSampleRate: SAMPLE_RATE,
                sampleCount: samples.length,
                frameSamples48k: 960,
                serial: Number.parseInt(sha(text, 8), 16)
            });
            const expected = samples.length / SAMPLE_RATE;
            const actual = await decodedSeconds(page, ogg);
            if (Math.abs(actual - expected) > 0.03) throw new Error(`decoded length ${actual.toFixed(3)}s != ${expected.toFixed(3)}s for "${text}"`);
            fs.writeFileSync(path.join(OUT_DIR, name), ogg);
            files[text] = name;
            total += ogg.length;
        }
        // 一覧に無いファイル（文を変えた・消した分）は消す
        const keep = new Set(Object.values(files));
        fs.readdirSync(OUT_DIR).filter(f => f.endsWith(".ogg") && !keep.has(f)).forEach(f => fs.unlinkSync(path.join(OUT_DIR, f)));
        const index = { model: settings.model, voice: settings.voice, style: settings.style, bitrate, files };
        fs.writeFileSync(INDEX_FILE, `${JSON.stringify(index, null, 2)}\n`);
        console.log(`wrote ${phrases.length} files, ${(total / 1024).toFixed(0)} KiB total, index: ${path.relative(ROOT, INDEX_FILE)}`);
    } finally {
        await context.close();
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const app = await loadAppModules();
    const phrases = app.question.getPresetQuestionPhrases();
    const settings = {
        model: args.model || DEFAULTS.model,
        voice: args.voice || DEFAULTS.voice,
        style: args.style ?? app.tts.DEFAULT_GEMINI_STYLE
    };
    if (args.command === "list") phrases.forEach(text => console.log(`${voiceFileName(text)}  ${text}`));
    else if (args.command === "synth") await runSynth(phrases, settings, args);
    else if (args.command === "encode") await runEncode(phrases, settings, args);
    else throw new Error("usage: gen_question_voice.mjs list | synth --credentials <file> | encode");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch((error) => {
        console.error(error.message || error);
        process.exit(1);
    });
}
