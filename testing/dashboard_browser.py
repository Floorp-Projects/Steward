"""Offline Chromium smoke test. Run after building the UI, with Playwright installed."""

from pathlib import Path
import argparse
import re
import subprocess

from playwright.sync_api import expect, sync_playwright


def exercise(browser, base, width):
    context = browser.new_context(
        locale="ja-JP",
        timezone_id="Asia/Tokyo",
        viewport={"width": width, "height": 900},
        service_workers="block",
    )
    context.route(
        "**/*",
        lambda r: r.continue_() if r.request.url.startswith(base + "/") else r.abort(),
    )
    page = context.new_page()
    errors, commands = [], []
    page.on("pageerror", lambda _: errors.append("page error"))
    page.on("request", lambda r: commands.append(1)
            if r.url == base + "/api" and r.method == "POST" else None)
    try:
        page.goto(base)
        login = page.get_by_role("button", name="Google でログイン")
        refresh = page.get_by_role("button", name="更新", exact=True)
        expect(login).to_be_visible()
        refresh.click()
        expect(login).to_be_enabled()
        login.click()
        expect(page.get_by_role("heading", name="作業キュー", exact=True)).to_be_visible()
        expect(page.get_by_text("閲覧できる調査記録の掲載状況")).to_be_visible()
        page.get_by_role("button", name="月別集計を開く").click()
        expect(page.get_by_text("対象なし", exact=True)).to_be_visible()
        expect(page.get_by_role("button", name="翌月")).to_be_disabled()
        expect(page.get_by_text("0 / 1 件", exact=True)).to_be_visible()
        page.get_by_role("button", name="前月").click()
        expect(page.get_by_text("0 / 0 件", exact=True)).to_be_visible()
        later = page.get_by_role("checkbox", name="再開理由と回帰に翌月以降の判定・訂正を含める")
        later.check()
        expect(later).to_be_checked()
        page.get_by_role("button", name="今月に戻る").click()
        expect(later).to_have_count(0)
        expect(page.get_by_text("0 / 1 件", exact=True)).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.get_by_role("button", name="月別集計を閉じる").click()
        expect(page.get_by_role("button", name="月別集計を開く")).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        expect(page.get_by_role("button", name=re.compile("緊急停止"))).to_be_disabled()
        pause = page.get_by_role("button", name=re.compile("一時停止"))
        # Reject only the attempted command. A read must re-evaluate current grants.
        page.route("**/api", lambda r: r.fulfill(status=403), times=1)
        pause.click()
        expect(page.get_by_text(re.compile("操作が拒否されました"))).to_be_visible()
        expect(page.get_by_role("button", name="ログアウト")).to_be_visible()
        assert len(commands) == 1
        # First interruption never reaches the server. The emergency path is
        # exercised separately. No earlier ID may starve the next receipt.
        page.route("**/api", lambda r: r.abort(), times=1)
        pause.click()
        expect(page.get_by_role("alert")).to_contain_text("操作結果が不明")
        refresh.click()
        expect(page.get_by_role("alert")).to_contain_text("未確認 1 件")

        def drop_after_commit(route):
            assert route.fetch().status == 200
            route.abort()

        page.route("**/api", drop_after_commit, times=1)
        pause.click()
        expect(page.get_by_role("alert")).to_contain_text("操作結果が不明")
        page.reload()
        expect(page.get_by_text("一時停止中", exact=True)).to_be_visible()
        refresh.click()
        expect(page.get_by_text(re.compile("一時停止は実行済み"))).to_be_visible()
        expect(page.get_by_role("alert")).to_contain_text("未確認 1 件")
        assert len(commands) == 3
        page.get_by_role("button", name=re.compile("再開")).click()
        expect(page.get_by_text("稼働中", exact=True)).to_be_visible()
        reason = page.get_by_role("combobox", name="#900001 再開理由")
        choice, label = {320: ("recurrence", "再発"), 390: ("other", "その他"),
                         1366: ("misclassification", "誤判定")}[width]
        reason.select_option(choice)
        page.get_by_role("button", name="記録する" if width == 320 else "訂正する").click()
        expect(page.get_by_text("再開理由 " + label, exact=True)).to_be_visible()
        page.reload()
        expect(page.get_by_text("再開理由 " + label, exact=True)).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.get_by_role("button", name="ログアウト").click()
        expect(login).to_be_visible()
        page.reload()
        expect(login).to_be_visible()
        assert not errors
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1],
                        help="Build root containing ui/dist")
    root = parser.parse_args().root.resolve()
    assert (root / "ui/dist/index.html").is_file()
    fixture = Path(__file__).with_name("dashboard_fixture.ts").resolve()
    process = subprocess.Popen(
        ["deno", "run", "--cached-only", "--no-prompt", "--allow-net=127.0.0.1",
         "--allow-read=ui/dist", str(fixture)],
        cwd=root, stdout=subprocess.PIPE, text=True,
    )
    try:
        base = process.stdout.readline().strip()
        assert re.fullmatch(r"http://127[.]0[.]0[.]1:[0-9]+", base)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True, args=[
                "--disable-background-networking", "--no-first-run", "--disable-sync",
            ])
            for width in (320, 390, 1366):
                exercise(browser, base, width)
                print(browser.version, width, "Workspace and command recovery OK")
            browser.close()
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=5)


if __name__ == "__main__":
    main()
