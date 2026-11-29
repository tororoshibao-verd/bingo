// _site とPagesはビルドが生成した設定を使う。ローカルのソースプレビューでは個別設定を優先する。
const siteRoot = new URL("../", import.meta.url);
const publishedSite = new URL("https://tororoshibao-verd.github.io/bingo/");
export let participantPage;

async function readJson(url, optional = false) {
    const response = await fetch(url, { cache: "no-store", credentials: "same-origin" });
    if (optional && response.status === 404) return undefined;
    if (!response.ok) throw new Error("Firebaseの接続設定を取得できません。");
    const text = await response.text();
    // 開発サーバーによっては、存在しないファイルに200でHTMLページを返す。
    if (optional && response.headers.get("content-type")?.includes("text/html") &&
        /^\s*(?:<!doctype html\b|<html\b)/i.test(text)) return undefined;
    return JSON.parse(text);
}

function checkWebConfig(config) {
    const fields = ["apiKey", "appId", "authDomain", "projectId", "databaseURL"];
    if (!config || fields.some(field => typeof config[field] !== "string" || !config[field].trim())) {
        throw new Error("FirebaseのWebアプリ設定を確認してください。");
    }
    return config;
}

export async function loadFirebaseConfig() {
    participantPage = undefined;
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
    const settings = await readJson(new URL("firebase-config.json", siteRoot));
    // ソース直配信用の目印。ビルドが作る配信ファイルには実際のWebアプリ設定が入る。
    if (loopback && settings?.localPreview === true && Object.keys(settings).length === 1) {
        const own = await readJson(new URL("firebase-config.local.json", siteRoot), true);
        if (own !== undefined) return checkWebConfig(own);

        const config = checkWebConfig(await readJson(new URL("firebase-config.json", publishedSite)));
        participantPage = new URL("card.html", publishedSite).href;
        return config;
    }
    return checkWebConfig(settings);
}
