// 進行役の画面。game.js でビンゴを計算し、storage.js を通じて同じルームのDBを読み書きする。
(() => {
    const byId = id => document.getElementById(id);
    let gameId = new URL(location.href).searchParams.get("gameId");
    let state = null;
    let cards = null;
    let online = false;
    let busy = false;
    let failed = false;
    let rolling = null;
    let notice = "";

    function setText(selector, value) {
        for (const node of document.querySelectorAll(selector)) {
            if (node.textContent !== String(value)) node.textContent = value;
        }
    }

    function message(text) {
        byId("host-message").textContent = text;
        byId("host-message").hidden = !text;
    }

    function errorText(error) {
        if (/permission[ _-]denied/i.test(error.code || error.message)) {
            return "ルームにアクセスできません。Firebaseの匿名認証とデータベースのルールを確認してください。";
        }
        if (error instanceof TypeError && /fetch|module|load/i.test(error.message)) {
            return "Firebaseを読み込めませんでした。ネットワーク接続と設定を確認して再読み込みしてください。";
        }
        // SDKのエラーには要求URLや設定値が入ることがある。画面にはアプリ側の案内だけを表示する。
        if (error.message === "進行状態が変わりました。最新の状態を確認してください。") {
            return "別の画面でゲームが進みました。最新の抽選履歴を確認してください。";
        }
        if (/^Firebase/.test(error.message)) {
            return "Firebaseに接続できません。通信・匿名認証・Webアプリの接続設定を確認してください。";
        }
        if (/^ゲーム(IDが正しく|が見つかり)/.test(error.message)) {
            return "ゲームが見つかりません。進行役のURLを確認してください。";
        }
        return "ルームを更新できませんでした。接続を確認して再読み込みしてください。";
    }

    function fail(error) {
        if (failed) return;
        failed = true;
        rolling?.cancel();
        for (const id of ["start-game", "draw-next", "end-game", "reset-game"]) byId(id).disabled = true;
        byId("host-role").textContent = "接続を確認";
        message(errorText(error));
    }

    function element(tag, content, className) {
        const node = document.createElement(tag);
        node.textContent = content;
        if (className) node.className = className;
        return node;
    }

    function letter(number) {
        return number ? "BINGO"[Math.floor((number - 1) / 15)] : "";
    }

    // 手順1　参加者にはカードのURLだけを共有する。QRの中身は同じURLで、生成はブラウザ内で行う。
    function showInvite() {
        const url = BingoStore.cardUrl(gameId);
        const link = byId("join-url");
        link.href = link.textContent = url;
        byId("local-link-note").hidden = !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
        try {
            const qr = qrcode(0, "M");
            qr.addData(url);
            qr.make();
            const size = 4;
            byId("join-qr").src = qr.createDataURL(size, size * 4);
            byId("join-qr").hidden = false;
        } catch {
            byId("join-qr").hidden = true;
            byId("copy-result").textContent = "参加URLを開いてカードを登録してください。";
            byId("copy-result").hidden = false;
        }
    }

    byId("copy-url").addEventListener("click", async () => {
        const link = byId("join-url");
        const result = byId("copy-result");
        try {
            await navigator.clipboard.writeText(link.href);
            result.textContent = "参加URLをコピーしました。";
        } catch {
            const range = document.createRange();
            range.selectNodeContents(link);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            result.textContent = "選択した参加URLをコピーしてください。";
        }
        result.hidden = false;
    });

    // 手順2　受付、抽選、終了の表示をDBのphaseに合わせる。回数と残り球は同じ履歴から求める。
    function renderControls() {
        if (failed || !state || cards === null) return;
        document.body.dataset.view = state.phase === "playing" ? "draw" : state.phase;
        byId("room-content").hidden = false;
        const disabled = busy || !online;
        const ended = state.phase === "finished";
        const playing = state.phase === "playing";
        const round = state.history.length;
        setText("#host-role", online ? "進行役" : "再接続中");
        setText(".js-round", round);
        setText(".js-player-count", cards.length);
        setText(".js-latest-letter", letter(state.history.at(-1)));
        setText(".js-latest-number", state.history.at(-1) ?? "―");
        setText("#remaining-balls", BINGO_BALL_COUNT - round);
        setText("#draw-next", round === BINGO_BALL_COUNT ? "75球すべて抽選済み" : "次の番号を引く");
        byId("start-game").disabled = disabled || state.phase !== "prepare";
        byId("draw-next").disabled = disabled || !playing || round === BINGO_BALL_COUNT;
        byId("end-game").disabled = disabled || !playing;
        byId("reset-game").disabled = disabled || !ended;
        message(online ? notice : "データベースに再接続しています。接続すると操作を再開できます。");
    }

    // 手順3　進行役でも参加者と同じ盤面と履歴を使う。スマホを閉じた参加者の当選も判定できる。
    function renderResults() {
        if (failed || !state || cards === null) return;
        const checked = cards.map(card => checkCardReport(card, state.history, null, { allowFallback: true }));
        const problem = checked.find(card => card.status === "unconfirmed");
        if (problem) {
            fail(new Error(problem.reason));
            return;
        }
        const groups = groupBingoWinners(checked);
        const nameCounts = new Map();
        for (const card of cards) nameCounts.set(card.displayName, (nameCounts.get(card.displayName) || 0) + 1);
        const label = card => nameCounts.get(card.displayName) > 1
            ? card.displayName + "（" + BingoStore.cardLabel(card.cardId) + "）" : card.displayName;

        const items = groups.map(group => {
            const item = document.createElement("li");
            item.append(element("span", "第" + group.firstBingoAt + "回", "badge"));
            if (group.cards.length > 1) item.append(element("span", group.cards.length + "人同着", "host-caption"));
            const names = element("div", "", "winner-names");
            for (const card of group.cards) names.append(element("strong", label(card), "winner-name"));
            item.append(names);
            return item;
        });
        const latest = groups.at(-1);
        items.at(-1)?.classList.add("latest-winners");
        byId("winner-list").replaceChildren(...items.map(item => item.cloneNode(true)).reverse());
        byId("result-winners").replaceChildren(...items);
        byId("winners-empty").hidden = byId("result-empty").hidden = groups.length > 0;
        setText("#winner-count", groups.reduce((sum, group) => sum + group.cards.length, 0));
        setText("#winner-announcement", latest ? "第" + latest.firstBingoAt + "回でビンゴ。 " + latest.cards.map(label).join("、") : "");
        byId("player-list").replaceChildren(...cards.map(card => element("li", label(card))));
        byId("players-empty").hidden = cards.length > 0;
        byId("draw-history").replaceChildren(...state.history.map(number =>
            element("li", String(number).padStart(2, "0"), "ball-" + letter(number).toLowerCase())));
        byId("history-empty").hidden = state.history.length > 0;
        renderControls();
    }

    // 演出はPCの表示だけを変える。別タブで先に抽選した場合や通信が途切れた場合は確定前に止める。
    function shuffleNumbers(pickedNumber) {
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return Promise.resolve(true);
        const preview = byId("draw-preview");
        const numbers = createNumberPool().filter(number => number !== pickedNumber);
        preview.hidden = false;
        byId("draw-label").textContent = "抽選中";
        return new Promise(resolve => {
            let ticks = 0;
            let timer;
            function finish(completed) {
                clearTimeout(timer);
                rolling = null;
                preview.hidden = true;
                byId("draw-label").textContent = "最新の番号";
                resolve(completed);
            }
            function tick() {
                if (ticks === 12) return finish(true);
                const index = Math.floor(Math.random() * numbers.length);
                const [number] = numbers.splice(index, 1);
                byId("preview-letter").textContent = letter(number);
                byId("preview-number").textContent = number;
                ticks++;
                timer = setTimeout(tick, 80);
            }
            rolling = { cancel: () => finish(false) };
            tick();
        });
    }

    // 手順4　書き込みには押した時点のrevisionを渡す。2つのタブが同時に押してもDBで1回だけ確定する。
    async function command(event) {
        const button = event.currentTarget;
        if (button.disabled || busy || !online || failed) return;
        const expected = state;
        let openingNextRoom = false;
        busy = true;
        notice = "";
        renderControls();
        try {
            switch (button.id) {
            case "start-game":
                await BingoStore.startGame(gameId, expected.revision);
                break;
            case "draw-next": {
                const remaining = createNumberPool().filter(number => !expected.history.includes(number));
                const { pickedNumber } = drawOne(remaining, expected.history);
                if (await shuffleNumbers(pickedNumber) && online && !failed) {
                    await BingoStore.drawNumber(gameId, expected.revision, pickedNumber);
                }
                break;
            }
            case "end-game":
                await BingoStore.finishGame(gameId, expected.revision);
                break;
            case "reset-game": {
                const next = new URL(location.href);
                next.searchParams.set("gameId", await BingoStore.createGame());
                location.assign(next.href);
                openingNextRoom = true;
                return;
            }
            }
        } catch (error) {
            notice = errorText(error);
        } finally {
            busy = openingNextRoom;
            renderControls();
        }
    }

    for (const id of ["start-game", "draw-next", "end-game", "reset-game"]) {
        byId(id).addEventListener("click", command);
    }

    // 手順5　URLにIDがなければ新規作成し、再読み込み用にIDをURLに残す。
    // 同じURLを開き直したときは、Firebaseの匿名UIDが作成者と一致することを確認して購読を始める。
    async function openRoom() {
        await BingoStore.connect();
        if (gameId === null) {
            gameId = await BingoStore.createGame();
            const hostUrl = new URL(location.href);
            hostUrl.searchParams.set("gameId", gameId);
            history.replaceState(null, "", hostUrl);
        } else if (!await BingoStore.isHost(gameId)) {
            const link = byId("open-participant");
            link.href = BingoStore.cardUrl(gameId);
            link.hidden = false;
            byId("host-role").textContent = "参加者用のご案内";
            message("この端末では進行できません。参加者はカード画面を開いてください。");
            return;
        }
        showInvite();
        BingoStore.subscribeConnection(connected => {
            online = connected;
            if (!online) rolling?.cancel();
            renderControls();
        });
        BingoStore.subscribeState(gameId, next => {
            if (!next) return fail(new Error("ゲームが見つかりません。進行役のURLを確認してください。"));
            if (state && state.revision !== next.revision) rolling?.cancel();
            state = next;
            renderResults();
        }, fail);
        BingoStore.subscribeCards(gameId, next => {
            cards = next;
            renderResults();
        }, fail);
    }

    window.addEventListener("pagehide", () => rolling?.cancel());
    window.addEventListener("pageshow", event => {
        // 「戻る」で以前の終了画面が復元されたときは、新しいルームへの移動が完了している。
        if (event.persisted && state?.phase === "finished") {
            busy = false;
            renderControls();
        }
    });
    openDuringBingoPublication(() => openRoom().catch(fail), () => {
        failed = true;
        rolling?.cancel();
        document.body.dataset.view = "loading";
        byId("room-content").hidden = true;
        byId("open-participant").hidden = true;
        byId("host-role").textContent = "公開終了";
        message(BINGO_CLOSED_NOTICE);
    });
})();
