// 手順1　ローカル配信ではGit管理外の設定ファイル、Firebase Hostingでは予約URLを読む。
// import.meta.url を基準にすることで、サイトをサブディレクトリに置いた場合も同じ設定を使う。
export async function loadFirebaseConfig() {
    const sources = [
        new URL("../firebase-config.local.json", import.meta.url),
        new URL("/__/firebase/init.json", location.origin),
    ];
    for (const source of sources) {
        try {
            const response = await fetch(source, { cache: "no-store" });
            if (!response.ok) continue;
            const config = await response.json();
            if (config.apiKey && config.projectId && config.databaseURL) return config;
        } catch {
            // Hosting以外では予約URLがHTMLまたは404を返すことがある。
        }
    }
    throw new Error("Firebaseの接続設定を読み込めません。Webアプリ設定とRealtime DatabaseのURLを確認してください。");
}
