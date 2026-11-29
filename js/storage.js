// index.html / card.html → 各画面のJS → BingoStore → Firebase Realtime Database の順で読み書きする。
// rooms/{gameId}/hostUid は進行役、state は全員の抽選履歴、cards/{uid} は参加者1人の確定カード。
const BingoStore = (() => {
    let session;
    let connecting;

    // 手順1　SDKを読み込み、ブラウザに保存された匿名認証を復元する。初参加時だけ新しいUIDを発行する。
    async function openSession() {
        const sdk = "https://www.gstatic.com/firebasejs/13.4.0";
        const [configModule, { initializeApp }, authSdk, database] = await Promise.all([
            import("./firebase-config.js"),
            import(`${sdk}/firebase-app.js`),
            import(`${sdk}/firebase-auth.js`),
            import(`${sdk}/firebase-database.js`),
        ]).catch(() => {
            throw new Error("Firebaseのプログラムを読み込めません。通信を確認してから再読み込みしてください。");
        });
        const config = await configModule.loadFirebaseConfig().catch(() => {
            throw new Error("Firebaseの接続設定を読み込めません。Webアプリ設定とRealtime DatabaseのURLを確認してください。");
        });
        try {
            const app = initializeApp(config);
            const auth = authSdk.getAuth(app);
            await auth.authStateReady();
            const user = auth.currentUser ?? (await authSdk.signInAnonymously(auth)).user;
            session = { database, db: database.getDatabase(app), uid: user.uid, participantPage: configModule.participantPage };
            return user.uid;
        } catch (error) {
            if (["auth/admin-restricted-operation", "auth/operation-not-allowed"].includes(error.code)) {
                throw new Error("Firebase Authenticationで匿名ログインを有効にしてください。");
            }
            throw new Error("Firebaseにログインできませんでした。通信と接続設定を確認してください。");
        }
    }

    function connect() {
        connecting ??= openSession().catch(error => {
            connecting = null;
            throw error;
        });
        return connecting;
    }

    function roomRef(gameId, child = "") {
        if (typeof gameId !== "string" || !/^[a-f0-9-]{36}$/.test(gameId)) {
            throw new Error("ゲームIDが正しくありません。進行役の参加リンクを開いてください。");
        }
        return session.database.ref(session.db, `rooms/${gameId}${child ? "/" + child : ""}`);
    }

    // 手順2　1ゲームに1つのURLを用意する。set で進行役と初期状態を一度に保存する。
    async function createGame() {
        const bytes = crypto.getRandomValues(new Uint8Array(18));
        const gameId = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
        await session.database.set(roomRef(gameId), {
            hostUid: session.uid,
            state: { phase: "prepare", revision: 0 },
        });
        return gameId;
    }

    async function isHost(gameId) {
        try {
            const snapshot = await session.database.get(roomRef(gameId, "hostUid"));
            return snapshot.val() === session.uid;
        } catch (error) {
            if (permissionDenied(error)) return false;
            throw error;
        }
    }

    function permissionDenied(error) {
        return /permission[ _-]denied/i.test(error.code || error.message);
    }

    function cardUrl(gameId) {
        const url = new URL(session.participantPage ?? "card.html", location.href);
        url.searchParams.set("gameId", gameId);
        return url.href;
    }

    function cardLabel(uid) {
        return "CARD-" + uid.slice(0, 6);
    }

    // Realtime Databaseは空配列を保存しないため、抽選前のhistoryは読み込み時に空配列に戻す。
    function readState(snapshot) {
        if (!snapshot.exists()) return null;
        const { phase, revision, history = [] } = snapshot.val();
        if (!["prepare", "playing", "finished"].includes(phase) || !Number.isInteger(revision)) {
            throw new Error("ゲームの進行状態を読み込めませんでした。");
        }
        validateBallList(history, "抽選履歴");
        return { phase, revision, history };
    }

    function readCard(gameId, snapshot) {
        if (!snapshot.exists()) return null;
        const { cardRows, displayName } = snapshot.val();
        validateCard(cardRows);
        return { gameId, cardId: snapshot.key, cardRows, displayName, registered: true };
    }

    // 手順3　参加ボタンでUIDをキーに1枚登録する。受付終了・他人名義・再登録はDBルールでも拒否する。
    async function registerCard(gameId, displayName) {
        const cardRef = roomRef(gameId, "cards/" + session.uid);
        const card = { displayName: displayName.trim() || cardLabel(session.uid), cardRows: createCard() };
        try {
            const result = await session.database.runTransaction(cardRef, saved => {
                if (saved === null) return card;
            }, { applyLocally: false });
            return readCard(gameId, result.snapshot);
        } catch (error) {
            if (!permissionDenied(error)) throw error;
            // 同じUIDの別タブが先に登録した場合、その1枚を復元する。
            const saved = await session.database.get(cardRef);
            if (saved.exists()) return readCard(gameId, saved);
            const state = await session.database.get(roomRef(gameId, "state"));
            if (!state.exists()) throw new Error("ゲームが見つかりません。参加リンクを確認してください。");
            if (state.child("phase").val() !== "prepare") throw new Error("このゲームの参加受付は終了しました。");
            throw new Error("カードを登録できません。表示名とデータベースのルールを確認してください。");
        }
    }

    // 手順4　onValue は初回と更新時の両方で呼ばれる。返した解除関数で前のゲームの購読を終了できる。
    function watch(ref, parse, onData, onError) {
        return session.database.onValue(ref, snapshot => {
            let value;
            try {
                value = parse(snapshot);
            } catch (error) {
                onError(error);
                return;
            }
            onData(value);
        }, onError);
    }

    function subscribeState(gameId, onState, onError) {
        return watch(roomRef(gameId, "state"), readState, onState, onError);
    }

    function subscribeCard(gameId, onCard, onError) {
        return watch(roomRef(gameId, "cards/" + session.uid), snap => readCard(gameId, snap), onCard, onError);
    }

    function subscribeCards(gameId, onCards, onError) {
        return watch(roomRef(gameId, "cards"), snapshot => {
            const cards = [];
            snapshot.forEach(child => { cards.push(readCard(gameId, child)); });
            return cards;
        }, onCards, onError);
    }

    function subscribeConnection(onChange) {
        const ref = session.database.ref(session.db, ".info/connected");
        return session.database.onValue(ref, snap => onChange(snap.val() === true));
    }

    // 手順5　開始・抽選・終了はstateへのトランザクション。表示していたrevisionが最新の場合だけ確定する。
    // 別タブが先に操作した場合は、サーバーの値で処理が再実行され、古い操作は取り消される。
    async function changeState(gameId, revision, requiredPhase, change) {
        const result = await session.database.runTransaction(roomRef(gameId, "state"), current => {
            // ローカルにまだ値がない場合は、サーバーとの比較で実データを取り直す。
            if (current === null) return null;
            if (current.revision !== revision || current.phase !== requiredPhase) return;
            return { ...current, ...change(current), revision: revision + 1 };
        }, { applyLocally: false });
        if (!result.committed || !result.snapshot.exists()) {
            throw new Error("進行状態が変わりました。最新の状態を確認してください。");
        }
        return readState(result.snapshot);
    }

    function startGame(gameId, revision) {
        return changeState(gameId, revision, "prepare", () => ({ phase: "playing" }));
    }

    function drawNumber(gameId, revision, pickedNumber) {
        return changeState(gameId, revision, "playing", current => {
            const history = current.history ?? [];
            const remaining = createNumberPool().filter(number => !history.includes(number));
            const number = pickedNumber ?? drawOne(remaining, history)?.pickedNumber;
            if (!remaining.includes(number)) throw new Error("この番号は抽選できません。抽選履歴を確認してください。");
            return { history: [...history, number] };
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
