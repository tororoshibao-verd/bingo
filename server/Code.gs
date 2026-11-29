// このファイルはGoogle Apps Scriptに配置する。キーとDBのURLはスクリプトプロパティから読む。
// ブラウザ → doPost → Firebase Authenticationの順に通信し、ゲームの読み書きは本人のIDトークンで行う。
function doPost(event) {
    const body = event && event.postData && event.postData.contents;
    if (typeof body !== "string" || body.length > 16384) return json_({ error: "INVALID_REQUEST" });

    let request;
    try {
        request = JSON.parse(body);
    } catch {
        return json_({ error: "INVALID_REQUEST" });
    }
    if (!request || typeof request !== "object" || Array.isArray(request)) {
        return json_({ error: "INVALID_REQUEST" });
    }

    const refreshing = request.action === "refresh";
    const fields = Object.keys(request).length;
    if (refreshing) {
        if (fields !== 2 || typeof request.refreshToken !== "string" || !request.refreshToken.trim()) {
            return json_({ error: "INVALID_REQUEST" });
        }
    } else if (request.action !== "signup" || fields !== 1) {
        return json_({ error: "INVALID_REQUEST" });
    }

    try {
        const properties = PropertiesService.getScriptProperties();
        const key = properties.getProperty("FIREBASE_WEB_API_KEY");
        const databaseURL = (properties.getProperty("FIREBASE_DATABASE_URL") || "").trim().replace(/\/$/, "");
        if (!key || !/^https:\/\/[a-z0-9-]+(?:\.firebaseio\.com|\.[a-z0-9-]+\.firebasedatabase\.app)$/.test(databaseURL)) {
            return json_({ error: "AUTH_UNAVAILABLE" });
        }

        // 初回は匿名ユーザーを作成する。再訪時は保存済みトークンを交換し、元のUIDを引き継ぐ。
        const endpoint = refreshing ? "https://securetoken.googleapis.com/v1/token"
            : "https://identitytoolkit.googleapis.com/v1/accounts:signUp";
        const response = UrlFetchApp.fetch(endpoint + "?key=" + encodeURIComponent(key), {
            method: "post",
            contentType: refreshing ? "application/x-www-form-urlencoded" : "application/json",
            payload: refreshing ? "grant_type=refresh_token&refresh_token=" + encodeURIComponent(request.refreshToken)
                : JSON.stringify({ returnSecureToken: true }),
            followRedirects: false,
            muteHttpExceptions: true,
        });

        const httpStatus = response.getResponseCode();
        const result = JSON.parse(response.getContentText());
        if (httpStatus !== 200) {
            const reason = result && result.error && result.error.message;
            const invalidSession = refreshing && ["INVALID_REFRESH_TOKEN", "TOKEN_EXPIRED", "USER_DISABLED", "USER_NOT_FOUND"].includes(reason);
            return json_({ error: invalidSession ? "INVALID_REFRESH_TOKEN" : "AUTH_UNAVAILABLE" });
        }
        const uid = refreshing ? result.user_id : result.localId;
        const idToken = refreshing ? result.id_token : result.idToken;
        const refreshToken = refreshing ? result.refresh_token : result.refreshToken;
        const expiresIn = Number(refreshing ? result.expires_in : result.expiresIn);
        if (typeof uid !== "string" || !uid || typeof idToken !== "string" ||
            typeof refreshToken !== "string" || !refreshToken || !Number.isInteger(expiresIn) || expiresIn <= 0) {
            return json_({ error: "AUTH_UNAVAILABLE" });
        }

        // 固定のFirebase HTTPSエンドポイントが今返したIDトークンで、匿名ログインであることも確かめる。
        // ブラウザから送られたJWTをデコードして本人確認する処理には使わない。
        const payload = idToken.split(".")[1];
        const padded = payload + "=".repeat((4 - payload.length % 4) % 4);
        const claims = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(padded)).getDataAsString("UTF-8"));
        if (claims.sub !== uid || !claims.firebase || claims.firebase.sign_in_provider !== "anonymous") {
            return json_({ error: refreshing ? "INVALID_REFRESH_TOKEN" : "AUTH_UNAVAILABLE" });
        }
        return json_({ uid: uid, idToken: idToken, refreshToken: refreshToken, expiresIn: expiresIn, databaseURL: databaseURL });
    } catch {
        // UrlFetchの例外にはキー付きURLが含まれ得る。例外本文やトークンを記録・返却しない。
        return json_({ error: "AUTH_UNAVAILABLE" });
    }
}

function json_(data) {
    return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}
