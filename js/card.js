// 同じ参加URLを開いても、匿名認証のUIDごとに別のカードが発行される。
(() => {
    const gameId = new URLSearchParams(location.search).get("gameId");
    const byId = (id) => document.getElementById(id);
    const board = byId("card-grid").tBodies[0];
    const nameInput = byId("entry-name");
    const entryFeedback = byId("entry-feedback");
    const nameButton = byId("register-card");
    const idButton = byId("register-card-id");
    let cardLabel;
    // undefined は初回のDB通知待ち、null は「その場所にデータがない」を表す。
    let game;
    let card;
    let connected = false;
    let registering = false;
    let failed = false;
    let loadedRoom = false;
    let displayedLayout = "";

    // 絵文字や結合文字も、参加者に見える一文字として数える。
    const segmenter = typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter("ja", { granularity: "grapheme" }) : null;

    // 読み上げ用の通知も実際に値が変わったときだけ更新する。
    function setText(id, value) {
        const element = byId(id);
        if (element.textContent !== value) element.textContent = value;
    }

    // 保存した横5行を同じ順で並べる。二回目以降の抽選は盤面を残し、開いた印だけを更新する。
    function renderBoard(cardRows, openCells) {
        const layout = JSON.stringify(cardRows);
        if (layout !== displayedLayout) {
            board.replaceChildren();
            for (const row of cardRows) {
                const tr = board.insertRow();
                for (const value of row) {
                    const cell = tr.insertCell();
                    if (value === BINGO_FREE) {
                        cell.className = "free-cell";
                        const heart = document.createElement("img");
                        heart.src = "images/heart.svg";
                        heart.width = 24;
                        heart.height = 20;
                        heart.alt = "";
                        cell.append(heart);
                    } else {
                        cell.dataset.number = value;
                    }
                    cell.append(String(value));
                    const description = document.createElement("span");
                    description.className = "sr-only";
                    if (value === BINGO_FREE) description.textContent = " 最初から開いています";
                    cell.append(description);
                }
            }
            displayedLayout = layout;
        }

        for (const row of board.rows) {
            for (const cell of row.cells) {
                if (!cell.hasAttribute("data-number")) continue;
                const opened = openCells[row.sectionRowIndex][cell.cellIndex];
                if (cell.classList.contains("is-open") === opened) continue;
                cell.classList.toggle("is-open", opened);
                cell.lastElementChild.textContent = opened ? " 抽選済み" : "";
            }
        }
    }

    function renderTicket() {
        // 進行役も同じ配置・同じ履歴で判定する。再接続後は閉じていた間の抽選も含めて復元できる。
        const { openCells, firstBingoAt } = getCardResult(card.cardRows, game.history);
        renderBoard(card.cardRows, openCells);
        setText("card-id", cardLabel);
        setText("card-name", card.displayName);
        const round = game.history.length;
        const latest = game.history.at(-1);
        setText("card-round", round ? `第${round}回の抽選` : "抽選待ち");
        setText("card-number", latest ? String(latest) : "―");
        setText("card-letter", latest ? "BINGO"[Math.floor((latest - 1) / 15)] : "");
        byId("card-letter").hidden = !latest;
        document.querySelector(".card-badge.state-playing").textContent = game.phase === "prepare" ? "開始待ち" : "ゲーム中";
        setText("card-sync", game.phase === "prepare" ? "参加登録が完了しました" : `第${round}回まで反映済み`);
        setText("card-result-round", firstBingoAt ? `第${firstBingoAt}回で当選しました！` : "");
        byId("card-result").hidden = !firstBingoAt;
    }

    function showFeedback(message = "", invalid = false) {
        setText("entry-feedback", message);
        entryFeedback.hidden = !message;
        nameInput.setAttribute("aria-invalid", String(invalid));
    }

    function updateEntryButtons() {
        const hasName = nameInput.value.trim() !== "";
        const available = document.body.dataset.cardState === "register" && connected && !registering;
        nameButton.disabled = !available || !hasName;
        idButton.hidden = hasName;
        idButton.disabled = !available || hasName;
    }

    function showView(view) {
        document.body.dataset.cardState = view;
        byId("card-loading").hidden = view !== "loading";
        byId("card-connection").hidden = connected || !["register", "playing"].includes(view);
        updateEntryButtons();
    }

    // SDKのエラー本文には接続先が含まれる場合があるので、画面には操作に合わせた案内を出す。
    function errorNotice(error, fallback) {
        const code = String(error?.code || "").toLowerCase().replaceAll("_", "-");
        if (code === "permission-denied" || code === "database/permission-denied") {
            return "アクセスが許可されませんでした。進行役に参加URLと受付状況を確認してください。";
        }
        if (code === "auth/network-request-failed" || code === "network-error") {
            return "通信できませんでした。ネットワーク接続を確認してから、もう一度お試しください。";
        }
        if (code.startsWith("auth/")) return "匿名認証に失敗しました。進行役に設定を確認してください。";
        return fallback;
    }

    function showError(message) {
        if (failed) return;
        failed = true;
        setText("card-error-reason", message);
        showView("error");
    }

    function showReadError(error) {
        showError(errorNotice(error, "ゲームの情報を読み込めませんでした。参加URLと接続を確認してください。"));
    }

    function render() {
        if (failed || !game || card === undefined) return;
        if (!card) {
            setText("entry-id", cardLabel);
            setText("fallback-id", cardLabel);
            showView(game.phase === "prepare" ? "register" : "closed");
            return;
        }

        try {
            renderTicket();
            showView(game.phase === "finished" ? "ended" : "playing");
        } catch {
            showError("カードの配置または抽選履歴を読み取れませんでした。進行役に確認してください。");
        }
    }

    // 手順3　参加ボタンで初めて rooms/{gameId}/cards/{uid} を作る。
    // 同じUIDのカードがあれば保存済みの配置を使う。通信中の二度押しを防ぐ。
    async function submitRegistration(displayName) {
        if (registering || !connected || document.body.dataset.cardState !== "register") return;
        registering = true;
        showFeedback("カードを登録しています…");
        updateEntryButtons();
        try {
            card = await BingoStore.registerCard(gameId, displayName);
            showFeedback();
            render();
        } catch (error) {
            showFeedback(errorNotice(error, "カードを登録できませんでした。受付状況を確認してから、もう一度お試しください。"));
        } finally {
            registering = false;
            updateEntryButtons();
        }
    }

    byId("entry-form").addEventListener("submit", (event) => {
        event.preventDefault();
        const name = nameInput.value.trim();
        if (!name) return;
        const characters = segmenter ? segmenter.segment(name) : name;
        if (Array.from(characters).length > 10) {
            showFeedback("表示名は10文字以内で入力してください。", true);
            return;
        }
        submitRegistration(name);
    });
    idButton.addEventListener("click", () => {
        if (!nameInput.value.trim()) submitRegistration("");
    });
    nameInput.addEventListener("input", () => {
        showFeedback();
        updateEntryButtons();
    });
    byId("retry-card").addEventListener("click", () => location.reload());

    // 手順4　匿名認証が終わってから、その部屋の進行状態と自分のカードだけを購読する。
    // onValue は初回に現在値を、以後は変更のたびに新しい値を渡す。抽選ボタンとの直接通信は不要。
    async function connect() {
        if (!gameId) {
            showError("進行役から受け取った参加URLかQRコードを開いてください。");
            return;
        }
        const uid = await BingoStore.connect();
        cardLabel = BingoStore.cardLabel(uid);

        BingoStore.subscribeConnection((online) => {
            connected = online;
            showView(document.body.dataset.cardState);
        });
        // rooms/{gameId}/state の phase と history は全端末で共通。
        BingoStore.subscribeState(gameId, (state) => {
            game = state;
            if (failed) return;
            if (!game) {
                if (loadedRoom) {
                    showView("reset");
                } else {
                    showError("ゲームが見つかりません。進行役に参加URLを確認してください。");
                }
                return;
            }
            if (!loadedRoom) {
                loadedRoom = true;
                // rooms/{gameId}/cards/{uid} は自分用。登録前は null、登録後は名前と25マスが届く。
                BingoStore.subscribeCard(gameId, (ownCard) => {
                    card = ownCard;
                    render();
                }, showReadError);
            }
            render();
        }, showReadError);
    }
    openDuringBingoPublication(() => connect().catch(showReadError), () => {
        failed = true;
        document.querySelector(".card-badge.state-closed").textContent = "公開終了";
        document.querySelector("#card-closed h1").textContent = "公開期間が終了しました";
        document.querySelector("#card-closed p").textContent = BINGO_CLOSED_NOTICE;
        showView("closed");
    });
})();
