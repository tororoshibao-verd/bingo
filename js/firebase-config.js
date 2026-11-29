// 認証用サーバーだけがFirebaseのWeb APIキーを使う。公開設定には窓口のURLを1件だけ載せる。
const configUrl = new URL("../runtime-config.json", import.meta.url);
const storageKey = configUrl.pathname;
const renewalMargin = 60_000;
let storePromise;
let endpointPromise;
let pending;
let pendingRejectedToken;

function loginError() {
    return new Error("Firebaseにログインできません。通信と認証サーバーの設定を確認してください。");
}

async function getEndpoint() {
    const response = await fetch(configUrl, { cache: "no-store", credentials: "omit" });
    if (!response.ok) throw loginError();
    const { authEndpoint } = await response.json();
    if (typeof authEndpoint !== "string" || !authEndpoint.trim()) throw loginError();
    const endpoint = new URL(authEndpoint, configUrl);
    const local = endpoint.origin === location.origin && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
    if ((!local && endpoint.protocol !== "https:") || endpoint.username || endpoint.password || endpoint.hash) throw loginError();
    return endpoint;
}

// 同じオリジンのタブで匿名ユーザーを共有する。読み出しと比較保存を1回のIndexedDBトランザクションで行う。
async function identity(update) {
    storePromise ??= new Promise((resolve, reject) => {
        const open = indexedDB.open("bonbon-bingo-auth", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("sessions");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(loginError());
    });
    const db = await storePromise;
    return new Promise((resolve, reject) => {
        const tx = db.transaction("sessions", update ? "readwrite" : "readonly");
        const store = tx.objectStore("sessions");
        const read = store.get(storageKey);
        let value;
        read.onsuccess = () => {
            value = update ? update(read.result) : read.result;
            if (update && value !== read.result) store.put(value, storageKey);
        };
        tx.oncomplete = () => resolve(value);
        tx.onabort = tx.onerror = () => reject(loginError());
    });
}

async function renew(before) {
    endpointPromise ??= getEndpoint().catch(() => { endpointPromise = null; throw loginError(); });
    const endpoint = await endpointPromise;
    const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify(before ? { action: "refresh", refreshToken: before.refreshToken } : { action: "signup" }),
        credentials: "omit", redirect: "follow", referrerPolicy: "no-referrer",
    });
    if (!response.ok) throw loginError();
    const value = await response.json();
    if (value.error === "INVALID_REFRESH_TOKEN") {
        const latest = await identity();
        if (latest && latest.refreshToken !== before?.refreshToken && latest.expiresAt > Date.now() + renewalMargin) return latest;
        const error = new Error("匿名認証が無効になりました。この端末のサイトデータを確認してください。");
        error.code = "AUTH_REVOKED";
        throw error;
    }
    const { uid, idToken, refreshToken, expiresIn, databaseURL } = value;
    const database = new URL(databaseURL);
    if (database.protocol !== "https:" || !/\.(firebaseio\.com|firebasedatabase\.app)$/.test(database.hostname)
        || database.username || database.password || database.pathname !== "/" || database.search || database.hash
        || ![uid, idToken, refreshToken].every(v => typeof v === "string" && v.length > 0)
        || (before && before.uid !== uid) || !Number.isFinite(expiresIn) || expiresIn <= 0) {
        throw loginError();
    }
    const next = { uid, idToken, refreshToken, databaseURL: database.origin, expiresAt: Date.now() + expiresIn * 1000 };
    // 同時に別タブが先に保存した場合はそちらのUID/トークンを使う。後から上書きしない。
    return identity(saved => saved && saved.idToken !== before?.idToken ? saved : next);
}

export async function currentSession(rejectedToken) {
    if (pending) {
        const forceAfter = rejectedToken && pendingRejectedToken !== rejectedToken;
        const session = await pending;
        // 通常の読込が先行して古いトークンを返した場合だけ、改めて更新する。
        if (forceAfter && session.idToken === rejectedToken) return currentSession(rejectedToken);
        return session;
    }
    pendingRejectedToken = rejectedToken;
    pending = (async () => {
        const stored = await identity();
        if (stored && stored.idToken !== rejectedToken && stored.expiresAt > Date.now() + renewalMargin) return stored;
        return renew(stored);
    })().catch(error => {
        if (error.code === "AUTH_REVOKED") throw error;
        throw loginError();
    }).finally(() => { pending = null; });
    return pending;
}
