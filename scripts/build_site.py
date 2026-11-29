"""PCとGitHub Pagesで共通の公開フォルダ _site を作成する。"""

import fcntl
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
PUBLIC_FILES = (
    "index.html", "card.html", "css/room.css", "css/style.css",
    "js/game.js", "js/storage.js", "js/firebase-config.js", "js/draw.js", "js/card.js",
    "js/vendor/qrcode-1.4.4.js", "js/vendor/qrcode-LICENSE.txt",
    "images/bow.svg", "images/candy.svg", "images/check.svg", "images/heart.svg",
    "images/hero.svg", "images/logo.svg", "images/sparkle.svg", "images/wrapper-left.svg",
    "images/wrapper-right.svg", "fonts/Fredoka-Bold.ttf", "fonts/Fredoka-OFL.txt",
)
FORBIDDEN = re.compile(
    rb"AIza[A-Za-z0-9_-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY-----|"
    rb'"type"\s*:\s*"service_account"|FIREBASE_WEB_CONFIG|firebase-config\.local\.json|'
    rb"GOCSPX-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}"
)


def read_source(name):
    path = ROOT / name
    if path.resolve() != path or not path.is_file():
        raise SystemExit(f"公開元ファイルがないか、リンクになっています: {name}")
    return path.read_bytes()


def public_config():
    # Actionsはシークレットから、手元のプレビューはGit管理外のWeb設定から取得する。
    source = os.environ.get("FIREBASE_WEB_CONFIG")
    try:
        if source is None:
            source = read_source("firebase-config.local.json")
        config = json.loads(source)
    except (OSError, ValueError):
        raise SystemExit("FirebaseのWeb設定をJSON形式で指定してください。") from None

    fields = ("apiKey", "appId", "authDomain", "projectId", "databaseURL")
    if not isinstance(config, dict) or any(
        not isinstance(config.get(name), str) or not config[name].strip() for name in fields
    ):
        raise SystemExit("FirebaseのWeb設定に必要な項目がありません。")
    if not re.fullmatch(r"AIza[A-Za-z0-9_-]{35}", config["apiKey"]):
        raise SystemExit("Firebase Webアプリ用のapiKeyを確認してください。")
    try:
        database = urlsplit(config["databaseURL"])
        valid_database = (
            database.scheme == "https" and database.hostname
            and database.hostname.endswith((".firebaseio.com", ".firebasedatabase.app"))
            and database.username is None and database.password is None and database.port is None
            and database.path in ("", "/") and not database.query and not database.fragment
        )
    except ValueError:
        valid_database = False
    if not valid_database:
        raise SystemExit("Firebase Realtime DatabaseのHTTPS URLを確認してください。")

    # 認証とDBが使う5項目だけを配信する。管理用の資格情報は成果物やログに書き出さない。
    public = {name: config[name] for name in fields if name != "apiKey"}
    if FORBIDDEN.search(json.dumps(public).encode()):
        raise SystemExit("Web設定の公開項目に秘密情報が含まれています。")
    public["apiKey"] = config["apiKey"]
    return json.dumps(public).encode("utf-8")


def build_site():
    site = ROOT / "_site"
    # 同時に実行したビルドの入れ替えが重ならないようにする。Mac・Linux共通のファイルロック。
    with Path(__file__).open("rb") as lock, TemporaryDirectory(prefix=".pages-build-", dir=ROOT) as temp:
        fcntl.flock(lock, fcntl.LOCK_EX)
        staging = Path(temp) / "new"
        staging.mkdir()

        # 過去の出力を丸ごと配信先から外す。リンクの場合もリンク自体だけを動かす。
        # 途中で検査に失敗した場合、以前のファイルや未検査のファイルを _site に残さない。
        if site.is_symlink() or site.is_dir():
            site.rename(Path(temp) / "previous")
        elif site.exists():
            raise SystemExit("_site がファイルになっています。配信フォルダを作成できません。")

        for name in PUBLIC_FILES:
            content = read_source(name)
            if FORBIDDEN.search(content):
                raise SystemExit(f"公開できない設定を検出しました: {name}")
            target = staging / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)

        (staging / "firebase-config.json").write_bytes(public_config())
        staging.rename(site)
    print(f"_site に公開用ファイル {len(PUBLIC_FILES) + 1} 件を用意しました。")


if __name__ == "__main__":
    build_site()
