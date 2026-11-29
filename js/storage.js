// /rooms/{gameId}/hostUid は進行役、state は抽選履歴、cards/{uid} は参加者の確定カード。
// 画面はこの窓口を使う。認証はサーバー経由、読み書きとリアルタイム通知はFirebaseのREST APIを使う。
const BingoStore = (() => {
    let sessionFor;
    let uid;
    const watchers = new Set();
    const connectionListeners = new Set();
    let connected = false;

    async function connect() {
        ({ currentSession: sessionFor } = await import("./firebase-config.js"));
        uid = (await sessionFor()).uid;
        return uid;
    }

    function roomPath(gameId, child = "") {
        if (typeof gameId !== "string" || !/^[a-f0-9-]{36}$/.test(gameId)) {
            throw new Error("ゲームIDが正しくありません。進行役の参加リンクを開いてください。");
        }
        return `rooms/${gameId}${child ? "/" + child : ""}`;
    }

    // Firebase IDトークンはこのリクエストだけに付ける。参加URLや画面のメッセージには含めない。
    function databaseUrl(session, path) {
        const url = new URL(path + ".json", session.databaseURL + "/");
        url.searchParams.set("auth", session.idToken);
        return url;
    }

    function denied() {
        const error = new Error("このゲームの読み書きが許可されていません。");
        error.code = "PERMISSION_DENIED";
        return error;
    }

    async function request(path, { method = "GET", value, etag, withTag = false } = {}) {
        const session = await sessionFor();
        const headers = {};
        if (withTag) headers["X-Firebase-ETag"] = "true";
        if (etag) headers["if-match"] = etag;
        if (value !== undefined) headers["Content-Type"] = "application/json";
        let response;
        try {
            response = await fetch(databaseUrl(session, path), {
                method, headers, body: JSON.stringify(value), cache: "no-store",
                credentials: "omit", referrerPolicy: "no-referrer",
            });
        } catch {
            throw new Error("Firebaseと通信できませんでした。接続を確認してください。");
        }
        if (response.status === 401 || response.status === 403) throw denied();
        if (response.status === 412) return { conflict: true };
        if (!response.ok) throw new Error("Firebaseのデータを読み書きできませんでした。");
        const tag = response.headers.get("ETag");
        if (withTag && !tag) throw new Error("Firebaseの変更履歴を確認できませんでした。");
        return { value: await response.json(), etag: tag };
    }

    // 手順1　ルームの初期状態と進行役UIDを一度に保存する。
    async function createGame() {
        const bytes = crypto.getRandomValues(new Uint8Array(18));
        const gameId = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
        await request(roomPath(gameId), { method: "PUT", value: { hostUid: uid, state: { phase: "prepare", revision: 0 } } });
        return gameId;
    }

    async function isHost(gameId) {
        try {
            return (await request(roomPath(gameId, "hostUid"))).value === uid;
        } catch (error) {
            if (error.code === "PERMISSION_DENIED") return false;
            throw error;
        }
    }

    function cardUrl(gameId) {
        const url = new URL("card.html", location.href);
        url.searchParams.set("gameId", gameId);
        return url.href;
    }

    function cardLabel(userId) {
        return "CARD-" + userId.slice(0, 6);
    }

    // RESTの部分更新では配列の添字もパスになる。連続した0始まりの添字を配列に戻す。
    function asArray(value) {
        if (Array.isArray(value) || !value || typeof value !== "object") return value;
        const keys = Object.keys(value);
        return keys.every((key, i) => key === String(i)) ? Object.values(value) : value;
    }

    function readState(value) {
        if (value === null) return null;
        const { phase, revision } = value;
        const history = asArray(value.history ?? []);
        if (!["prepare", "playing", "finished"].includes(phase) || !Number.isInteger(revision)) {
            throw new Error("ゲームの進行状態を読み込めませんでした。");
        }
        validateBallList(history, "抽選履歴");
        return { phase, revision, history };
    }

    function readCard(gameId, cardId, value) {
        if (value === null) return null;
        const cardRows = asArray(value.cardRows).map(asArray);
        validateCard(cardRows);
        return { gameId, cardId, cardRows, displayName: value.displayName, registered: true };
    }

    // 手順2　同じ参加URLから、匿名UIDの場所が空のときだけ1枚保存する。別タブが先に登録したら復元する。
    async function registerCard(gameId, displayName) {
        const path = roomPath(gameId, "cards/" + uid);
        const saved = (await request(path)).value;
        if (saved) return readCard(gameId, uid, saved);
        const card = { displayName: displayName.trim() || cardLabel(uid), cardRows: createCard() };
        try {
            const result = await request(path, { method: "PUT", etag: "null_etag", value: card });
            if (!result.conflict) return readCard(gameId, uid, result.value);
        } catch (error) {
            if (error.code !== "PERMISSION_DENIED") throw error;
        }
        const winner = (await request(path)).value;
        if (winner) return readCard(gameId, uid, winner);
        const state = (await request(roomPath(gameId, "state"))).value;
        if (!state) throw new Error("ゲームが見つかりません。参加リンクを確認してください。");
        if (state.phase !== "prepare") throw new Error("このゲームの参加受付は終了しました。");
        throw denied();
    }

    function updateConnection() {
        const next = watchers.size > 0 && [...watchers].every(watcher => watcher.ready);
        if (next === connected) return;
        connected = next;
        for (const listener of connectionListeners) listener(next);
    }

    function subscribeConnection(listener) {
        connectionListeners.add(listener);
        listener(connected);
        return () => connectionListeners.delete(listener);
    }

    // SSEのputは指定位置を置換し、patchは指定した子だけを更新する。nullはその子の削除。
    function replaceAt(tree, keys, value) {
        if (!keys.length) return value;
        const [key, ...rest] = keys;
        const result = Object.assign(Object.create(null), tree);
        const child = replaceAt(result[key], rest, value);
        if (child === null) delete result[key];
        else result[key] = child;
        return Object.keys(result).length ? result : null;
    }

    function mergeEvent(tree, kind, payload) {
        const keys = payload.path.split("/").filter(Boolean);
        if (kind === "put") return replaceAt(tree, keys, payload.data);
        for (const [key, value] of Object.entries(payload.data)) {
            tree = replaceAt(tree, [...keys, ...key.split("/")], value);
        }
        return tree;
    }

    // 手順3　EventSourceで初回の全体データと、その後の変更を受け取る。
    // 再接続時の最初のputで状態を復元する。切断中は両画面のボタンを止める。
    function watch(path, parse, onData, onError) {
        const watcher = { ready: false };
        watchers.add(watcher);
        updateConnection();
        let source, timer, tree = null, generation = 0, delay = 1000;

        function close() {
            generation++;
            clearTimeout(timer);
            source?.close();
            source = null;
            watcher.ready = false;
            updateConnection();
        }

        function stop() {
            close();
            watchers.delete(watcher);
            updateConnection();
        }

        function fail(error) {
            stop();
            onError(error);
        }

        function schedule(checkRead = false) {
            close();
            timer = setTimeout(() => open(checkRead), delay);
            delay = Math.min(delay * 2, 15000);
        }

        async function open(checkRead = false, rejectedToken) {
            const current = ++generation;
            try {
                const session = await sessionFor(rejectedToken);
                if (current !== generation) return;
                // EventSourceのerrorはHTTP状態を公開しない。再試行時だけGETでアクセス権を確認する。
                if (checkRead) await request(path);
                if (current !== generation) return;
                const stream = source = new EventSource(databaseUrl(session, path));
                const apply = event => {
                    if (current !== generation) return;
                    let result;
                    try {
                        tree = mergeEvent(tree, event.type, JSON.parse(event.data));
                        result = parse(tree);
                    } catch {
                        return fail(new Error("ゲームのデータを読み込めませんでした。"));
                    }
                    delay = 1000;
                    watcher.ready = true;
                    onData(result);
                    updateConnection();
                };
                stream.addEventListener("put", apply);
                stream.addEventListener("patch", apply);
                stream.addEventListener("cancel", () => { if (current === generation) fail(denied()); });
                function renewStream() {
                    if (current !== generation) return;
                    close();
                    open(false, session.idToken);
                }
                stream.addEventListener("auth_revoked", renewStream);
                stream.onerror = () => { if (current === generation) schedule(true); };
                timer = setTimeout(renewStream, Math.max(1000, session.expiresAt - Date.now() - 45000));
            } catch (error) {
                if (current !== generation) return;
                if (error.code === "PERMISSION_DENIED" || error.code === "AUTH_REVOKED") fail(error);
                else schedule(true);
            }
        }

        open();
        return stop;
    }

    function subscribeState(gameId, onState, onError) {
        return watch(roomPath(gameId, "state"), readState, onState, onError);
    }

    function subscribeCard(gameId, onCard, onError) {
        return watch(roomPath(gameId, "cards/" + uid), value => readCard(gameId, uid, value), onCard, onError);
    }

    function subscribeCards(gameId, onCards, onError) {
        return watch(roomPath(gameId, "cards"), value => Object.entries(value ?? {})
            .map(([cardId, card]) => readCard(gameId, cardId, card)), onCards, onError);
    }

    // 手順4　現在値とETagを読み、表示時のrevisionと一致したら条件付きPUTで更新する。
    // GETからPUTの間に別端末が進めた場合、Firebaseが412を返す。二重抽選を防いで最新表示を待つ。
    async function changeState(gameId, revision, requiredPhase, change) {
        const path = roomPath(gameId, "state");
        const { value, etag } = await request(path, { withTag: true });
        const current = readState(value);
        const stale = () => new Error("進行状態が変わりました。最新の状態を確認してください。");
        if (current?.revision !== revision || current.phase !== requiredPhase) throw stale();
        const next = { ...value, ...change(current), revision: revision + 1 };
        const result = await request(path, { method: "PUT", etag, value: next });
        if (result.conflict) throw stale();
        return readState(result.value);
    }

    function startGame(gameId, revision) {
        return changeState(gameId, revision, "prepare", () => ({ phase: "playing" }));
    }

    function drawNumber(gameId, revision, pickedNumber) {
        return changeState(gameId, revision, "playing", current => {
            const remaining = createNumberPool().filter(number => !current.history.includes(number));
            const number = pickedNumber ?? drawOne(remaining, current.history)?.pickedNumber;
            if (!remaining.includes(number)) throw new Error("この番号は抽選できません。抽選履歴を確認してください。");
            return { history: [...current.history, number] };
        });
    }

    function finishGame(gameId, revision) {
        return changeState(gameId, revision, "playing", () => ({ phase: "finished" }));
    }

    return {
        connect, createGame, isHost, cardUrl, cardLabel, registerCard,
        subscribeState, subscribeCard, subscribeCards, subscribeConnection,
        startGame, drawNumber, finishGame,
    };
})();
