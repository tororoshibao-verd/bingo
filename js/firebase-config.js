// ビルドが作ったブラウザ用の設定を読む。配置先が /bingo/ でも同じファイルに到達する。
export async function loadFirebaseConfig() {
    const url = new URL("../firebase-config.json", import.meta.url);
    const response = await fetch(url, { cache: "no-store", credentials: "same-origin" });
    if (!response.ok) throw new Error("Firebaseの接続設定を読み込めません。");
    return response.json();
}
