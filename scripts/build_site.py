"""PCとGitHub Pagesで共通の公開フォルダ _site を作成する。"""

import fcntl
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory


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
    try:
        config = json.loads(read_source("runtime-config.json"))
    except (OSError, ValueError):
        raise SystemExit("runtime-config.json のJSONを確認してください。") from None
    if not isinstance(config, dict) or set(config) != {"authEndpoint"}:
        raise SystemExit("runtime-config.json に設定できるのは authEndpoint のみです。")
    endpoint = config["authEndpoint"]
    if not isinstance(endpoint, str) or not re.fullmatch(
        r"https://script\.google\.com/macros/s/AKfycb[A-Za-z0-9_-]+/exec", endpoint
    ):
        raise SystemExit("authEndpoint に公開した Apps Script の /exec URL を設定してください。")
    return json.dumps({"authEndpoint": endpoint}).encode("utf-8")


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

        for name in (*PUBLIC_FILES, "runtime-config.json"):
            content = public_config() if name == "runtime-config.json" else read_source(name)
            if FORBIDDEN.search(content):
                raise SystemExit(f"公開できない設定を検出しました: {name}")
            target = staging / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)

        staging.rename(site)
    print(f"_site に公開用ファイル {len(PUBLIC_FILES) + 1} 件を用意しました。")


if __name__ == "__main__":
    build_site()
