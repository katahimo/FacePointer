// リポジトリに入れた質問モードの音声（scripts/gen_question_voice.mjs で作る）。合成より先に使う
const VOICE_DIR = "media/voice/";

let indexPromise = null;

// 文 → ファイル名。Ogg Opus を再生できないブラウザ（古い Safari など）では空にして、合成・ブラウザの音声に回す
function loadIndex() {
    if (!indexPromise) {
        const playable = typeof Audio === "function" && new Audio().canPlayType("audio/ogg; codecs=opus") !== "";
        indexPromise = !playable ? Promise.resolve(new Map()) : fetch(`${VOICE_DIR}index.json`)
            .then(response => (response.ok ? response.json() : null))
            .then(data => new Map(Object.entries(data?.files || {})))
            .catch(() => new Map());
    }
    return indexPromise;
}

export async function getBundledVoiceTexts() {
    return new Set((await loadIndex()).keys());
}

export async function getBundledVoice(text) {
    const file = (await loadIndex()).get(text);
    if (!file) return null;
    try {
        const response = await fetch(`${VOICE_DIR}${file}`);
        if (!response.ok) return null;
        // 配る側の Content-Type に頼らず、形式を決めて渡す
        return new Blob([await response.arrayBuffer()], { type: "audio/ogg" });
    } catch {
        return null;
    }
}
