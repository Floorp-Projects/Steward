"""Offline Chromium smoke test. Run after building the UI, with Playwright installed."""

from pathlib import Path
import argparse
import re
import subprocess
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright


def exercise(browser, base, width, screenshots=None):
    context = browser.new_context(
        locale="ja-JP",
        timezone_id="Asia/Tokyo",
        viewport={"width": width, "height": 900},
        service_workers="block",
    )
    faults = []
    guide_requests = []
    link_requests = []
    missing_month = width == 320
    missing_decisions = width == 390
    missing_classify = width == 1366
    quota_mode = None
    capacity = None
    post_state = "dispatching"
    jira_state = "recent"
    receiver_state = "current"
    worker_state = "normal"
    gateway_state = "gatewayReleased"

    def dispatch(route):
        nonlocal missing_month, missing_decisions, missing_classify
        req = route.request
        if not req.url.startswith(base + "/"):
            return route.abort()
        if req.url.startswith(base + "/assets/CaseLinks-"):
            link_requests.append(1)
            if width == 390 and len(link_requests) == 1:
                return route.abort()
        if req.url.startswith(base + "/assets/QAGuidance-"):
            guide_requests.append(1)
            if width == 390 and len(guide_requests) == 1:
                return route.abort()
        if missing_classify and req.url.startswith(base + "/assets/Classify-"):
            missing_classify = False
            return route.abort()
        if missing_decisions and req.url.startswith(base + "/assets/Decisions-"):
            missing_decisions = False
            return route.abort()
        if missing_month and req.url.startswith(base + "/assets/Month-"):
            missing_month = False
            return route.abort()
        if req.url == base + "/api" and req.method == "POST" and faults:
            return faults.pop(0)(route)
        if quota_mode and req.url == base + "/api" and req.method == "GET":
            return route.continue_(headers={**req.headers, "X-Fixture-Quota": quota_mode})
        if capacity and req.url == base + "/api" and req.method == "GET":
            return route.continue_(headers={**req.headers, "X-Fixture-Archive": capacity,
                                            "X-Fixture-Gateway": gateway_state,
                                            "X-Fixture-Post": post_state,
                                            "X-Fixture-Receiver": receiver_state,
                                            "X-Fixture-Worker": worker_state,
                                            "X-Fixture-Jira": jira_state})
        return route.continue_()

    context.route("**/*", dispatch)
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
        if width == 390:
            expect(page.get_by_role("alert")).to_contain_text("判断フォームを読み込めません")
            expect(page.get_by_role("button", name=re.compile("一時停止"))).to_be_enabled()
            expect(page.get_by_role("region", name="#7 互換性の判断")).to_have_count(0)
            expect(page.get_by_text("関連記録を読み込めません。再読み込みしてください。")).to_be_visible()
            expect(page.locator(".case-links")).to_have_count(0)
            expect(page.locator(".case-notes")).to_have_count(0)
            assert not guide_requests
            page.locator(".qa-guide summary").first.click()
            expect(page.get_by_text("確認手順を読み込めません。再読み込みしてください。")).to_be_visible()
            expect(page.locator(".qa-wait").filter(has_text="QA・必須 CI の実行計画を確認できません")).to_be_visible()
            expect(page.get_by_role("button", name=re.compile("一時停止"))).to_be_enabled()
            page.reload()
            expect(page.get_by_role("region", name="#7 互換性の判断")).to_be_visible()
        expect(page.get_by_role("heading", name="作業キュー", exact=True)).to_be_visible()
        intake = page.locator(".manual-intake")
        expect(intake).to_be_visible()
        expect(intake).to_contain_text("初回分類の手動確認待ち 1 件")
        expect(intake).to_contain_text("非公開の受付一覧")
        expect(page.locator("body")).not_to_contain_text("920817")
        assert intake.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            intake.screenshot(path=screenshots / f"Steward-Manual-Intake-{width}.png")
        expect(page.get_by_text("閲覧できる調査記録の掲載状況")).to_be_visible()
        measurement = page.get_by_text("使用量を取得できません。次の更新時に再確認します。", exact=True)
        expect(measurement).to_be_visible()
        knowledge = page.get_by_role("group", name="閲覧できる機能別知識の掲載状況")
        for label in ("承認待ち", "既掲載分の再確認"):
            row = knowledge.locator("dl > div").filter(has_text=label)
            expect(row.locator("dd")).to_have_text("1 件")
        expect(knowledge).to_contain_text("各機能の次の掲載候補")
        expect(knowledge).to_contain_text("過去の承認と出典")
        assert knowledge.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        expect(page.get_by_text("spec-3", exact=False)).to_have_count(0)
        expect(page.get_by_text("Jira への優先度変更理由の掲載状況")).to_be_visible()
        quota = page.get_by_role("group", name="契約枠の最終確認")
        expect(quota.get_by_text("契約内の残量あり", exact=True)).to_be_visible()
        expect(quota.get_by_text(re.compile("確認期限を過ぎています"))).to_be_visible()
        expect(quota.locator("time")).to_have_count(2)
        assert quota.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        quota_mode = "fail"
        refresh.click()
        warning = quota.get_by_role("status")
        expect(warning).to_contain_text("直近の契約枠の照会に失敗しました")
        expect(warning).to_contain_text("現在の残量は確認できません")
        expect(quota.locator("time")).to_have_count(3)
        assert quota.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            quota.screenshot(path=screenshots / f"Steward-Quota-Read-{width}.png")
        quota_mode = "restore"
        refresh.click()
        expect(warning).to_have_count(0)
        expect(quota.locator("time")).to_have_count(2)
        quota_mode = None
        monitors = page.locator("details.monitor-report")
        toggle = monitors.locator("summary")
        expect(toggle).to_contain_text("要確認 8 件")
        expect(toggle).to_contain_text("Discord 投稿 · 送信中の記録あり")
        expect(toggle.get_by_text("QA 保管先 · 残量わずか")).to_be_visible()
        expect(toggle).to_contain_text("GitHub 照合待ち 1 種類")
        expect(toggle).to_contain_text("終了未確認 1 件")
        expect(toggle).to_contain_text("記録なし 6 件")
        expect(toggle.get_by_text("Discord 受信結果が未確認")).to_be_visible()
        assert toggle.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        expect(toggle.get_by_text("スレッド作成結果が未確認")).to_be_visible()
        toggle.focus()
        toggle.press("Enter")
        expect(monitors.get_by_role("listitem")).to_have_count(20)
        for service, phase, result in (
            ("GitHub 開閉通知の照合", "次回待ち", "処理あり"),
            ("終了案件の再評価", "次回待ち", "確認待ちあり"),
            ("QA 原本の保管容量", "次回待ち", "残量わずか"),
            ("作業監視", "次回待ち", "今回の処理なし"),
            ("既存案件の取込", "次回予定超過", "処理あり"),
            ("Discord 配信", "監視終了", "巡回エラー"),
            ("Discord 投稿台帳", "次回待ち", "送信中の記録あり"),
            ("Discord スレッド作成", "次回待ち", "作成結果が未確認"),
            ("自動順位の判定", "次回待ち", "今回の処理なし"),
            ("Discord 受信接続", "更新期限内", "通常指示を保留中"),
            ("Discord 受信台帳", "次回待ち", "受信結果が未確認"),
            ("Jira 配信", "終了未確認", "確認待ちあり"),
        ):
            item = monitors.get_by_role("listitem").filter(has_text=service)
            expect(item).to_contain_text(phase)
            expect(item).to_contain_text(result)
            expect(item.locator("time")).to_have_count(2)
        expect(monitors.get_by_role("listitem").filter(has_text="正式 QA")).to_contain_text("記録なし")
        expect(monitors.get_by_text(re.compile("指示を再送せず"))).to_be_visible()
        expect(monitors.get_by_text(re.compile("返信は元投稿と送信予約"))).to_be_visible()
        recheck = monitors.get_by_role("listitem").filter(has_text="終了案件の再評価")
        expect(recheck.get_by_text(re.compile("人が閉じた案件は再開の提案"))).to_be_visible()
        assert recheck.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            recheck.screenshot(path=screenshots / f"Steward-Reassessment-{width}.png")
        # Both warnings must remain legible without a clipped or orphaned last line.
        warning = monitors.get_by_role("listitem").filter(has_text="Discord 受信台帳").locator("p.attention")
        assert warning.evaluate("""p => {
            if (p.scrollWidth > p.clientWidth) return false;
            const range = document.createRange();
            range.selectNodeContents(p);
            const lines = [...range.getClientRects()].filter(r => r.width > 0);
            const em = parseFloat(getComputedStyle(p).fontSize);
            return lines.length > 0 && lines.every(r => r.width >= 4 * em);
        }""")
        assert monitors.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        storage = monitors.get_by_role("listitem").filter(has_text="QA 原本の保管容量")
        expect(storage).to_contain_text("保管上限とディスクの空き")
        assert storage.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            storage.screenshot(path=screenshots / f"Steward-Archive-{width}.png")
            item = monitors.get_by_role("listitem").filter(has_text="Discord 受信台帳")
            item.screenshot(path=screenshots / f"Steward-Discord-Inbox-{width}.png")
        posts = monitors.get_by_role("listitem").filter(has_text="Discord 投稿台帳")
        expect(posts).to_contain_text("担当を切り替える前に")
        assert posts.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            posts.screenshot(path=screenshots / f"Steward-Post-{width}.png")
        receiver = monitors.get_by_role("listitem").filter(has_text="GitHub 受信")
        expect(receiver).to_contain_text("24 時間以内に受付失敗")
        expect(receiver).to_contain_text("受付履歴")
        expect(receiver).to_contain_text("更新期限内")
        expect(receiver).to_contain_text("直近の 4xx")
        expect(receiver).to_contain_text("直近の 5xx")
        expect(receiver.locator("time")).to_have_count(5)
        expect(toggle).to_contain_text("配信 ID の衝突（409）")
        expect(receiver).to_contain_text("同じ配信 ID で異なる通知")
        expect(receiver).to_contain_text("再送せず、GitHub")
        expect(receiver.get_by_text("配信 ID の衝突（409）")).to_be_visible()
        assert receiver.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            receiver.screenshot(path=screenshots / f"Steward-Conflict-{width}.png")
        expect(toggle).to_contain_text("GitHub 受信 · 受付失敗")
        gateway = monitors.get_by_role("listitem").filter(has_text="Discord 受信接続")
        expect(toggle).to_contain_text("Discord 受信接続 · 通常指示を保留中")
        expect(gateway).to_contain_text("切断中の履歴と担当世代")
        expect(gateway).to_contain_text("更新の期限")
        assert gateway.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            gateway.screenshot(path=screenshots / f"Steward-Gateway-{width}.png")
        gateway_state = "gatewayDenied"
        capacity = "capacityLow"
        refresh.click()
        expect(gateway).to_contain_text("接続許可を確認できず")
        expect(toggle).to_contain_text("Discord 受信接続 · 監視終了")
        gateway_state = "stale"
        refresh.click()
        expect(toggle).to_contain_text("Discord 受信接続 · 次回予定超過")
        expect(gateway).to_contain_text("最後の記録")
        expect(gateway).to_contain_text("以前の受付許可は現在の接続を保証しません")
        if screenshots:
            gateway.screenshot(path=screenshots / f"Steward-Gateway-Stale-{width}.png")
        gateway_state = "gatewayWaiting"
        receiver_state = "stale"
        capacity = "capacityLow"
        refresh.click()
        expect(toggle).to_contain_text("GitHub 受信 · 次回予定超過")
        expect(toggle).to_contain_text("配信 ID の衝突（409）")
        expect(toggle).to_contain_text("要確認 8 件")
        expect(gateway).to_contain_text("再接続の待機中")
        expect(receiver).to_contain_text("受信プロセス")
        expect(receiver).not_to_contain_text("更新期限内")
        expect(receiver).to_contain_text("受付台帳を照合")
        assert receiver.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            receiver.screenshot(path=screenshots / f"Steward-Receiver-{width}.png")
        receiver_state = "current"
        gateway_state = "gatewayReleased"
        capacity = "capacityFull"
        post_state = "lookupOnly"
        refresh.click()
        expect(toggle).to_contain_text("Discord 投稿 · 投稿の照合待ち")
        expect(toggle).not_to_contain_text("Discord 受信接続")
        expect(gateway).to_contain_text("通常指示の受付を許可")
        expect(toggle).to_contain_text("GitHub 受信 · 受付失敗")
        expect(receiver).not_to_contain_text("受信プロセス")
        expect(posts).to_contain_text("再送せず、元のスレッド")
        expect(posts).not_to_contain_text("担当を切り替える前に")
        expect(toggle).to_contain_text("QA 保管先 · 保存余力なし")
        expect(storage).to_contain_text("既存の原本を残したまま")
        expect(storage).not_to_contain_text("保管上限とディスクの空き")
        assert storage.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            storage.screenshot(path=screenshots / f"Steward-Archive-Full-{width}.png")
        post_state = "idle"
        refresh.click()
        expect(toggle).to_contain_text("要確認 6 件")
        expect(toggle).to_contain_text("QA 保管先 · 保存余力なし")
        expect(posts).to_contain_text("未確定の予約なし")
        capacity = "capacityOk"
        refresh.click()
        expect(storage).to_contain_text("残量に余裕あり")
        expect(storage).not_to_contain_text("保留分を再取得")
        expect(toggle).not_to_contain_text("QA 保管先")
        expect(toggle).to_contain_text("要確認 5 件")
        worker = monitors.get_by_role("listitem").filter(has_text="作業監視")
        worker_state = "held"
        refresh.click()
        expect(toggle).to_contain_text("作業環境の確認待ち")
        expect(toggle).to_contain_text("要確認 6 件")
        expect(worker).to_contain_text("作業環境の照合が必要")
        expect(worker).to_contain_text("未登録の環境を検出したか、環境一覧の確認が中断されました")
        expect(worker).to_contain_text("生成・削除記録")
        expect(worker).to_contain_text("再起動だけでは保留は解除されません")
        assert worker.evaluate("e => e.scrollWidth <= e.clientWidth")
        assert toggle.evaluate("e => e.scrollWidth <= e.clientWidth")
        if screenshots:
            worker.screenshot(path=screenshots / f"Steward-Workspace-Hold-{width}.png")
        worker_state = "normal"
        refresh.click()
        expect(worker).to_contain_text("今回の処理なし")
        expect(worker).not_to_contain_text("環境一覧の確認が中断")
        expect(toggle).not_to_contain_text("作業環境の確認待ち")
        expect(toggle).to_contain_text("要確認 5 件")
        jira = monitors.get_by_role("listitem").filter(has_text="Jira 配信")
        expect(jira).to_contain_text("前回の結果")
        page_link = page.get_by_role("link", name="#11 調査ページ（新しいタブ）")
        notes = page.locator(".jobs tr").filter(has=page.get_by_text("#11", exact=True)).locator(".case-notes")
        expect(page_link).to_have_attribute("href", "https://tracking.invalid/wiki/pages/viewpage.action?pageId=25")
        expect(page_link).to_have_attribute("rel", "noopener noreferrer")
        expect(notes.locator("li")).to_have_count(2)
        notes.locator("summary").focus()
        page.keyboard.press("Enter")
        expect(notes).to_contain_text("現在の QA 判定は含みません")
        expect(notes.locator("li").first).to_contain_text("再現と受入条件")
        expect(notes.locator("li").last).to_contain_text("変更と判断")
        expect(notes.locator("li").last).to_contain_text("試行 1")
        expect(notes.locator("li").last).to_be_visible()
        for excluded in ("synthetic-approver", "synthetic-step", "synthetic-actor"):
            expect(page.locator("body")).not_to_contain_text(excluded)
        assert notes.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            notes.screenshot(path=screenshots / f"Steward-Investigation-{width}.png")
        jira_state = "late"
        refresh.click()
        expect(toggle).to_contain_text("要確認 6 件")
        expect(toggle).to_contain_text("うち長時間 1 件")
        expect(jira).to_contain_text("長時間の終了未確認")
        expect(page_link).to_have_count(0)
        expect(notes).to_have_count(0)
        expect(jira).to_contain_text("再実行の前に")
        assert jira.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            jira.screenshot(path=screenshots / f"Steward-Prolonged-{width}.png")
        change_status = page.get_by_role("status", name="Jira のステータス変更")
        expect(change_status).to_contain_text("このページで")
        expect(change_status).to_contain_text("再送せず")
        expect(change_status).to_contain_text("新しい進捗記録と承認")
        for label, count in (("照合待ち", "2 件"), ("未反映確定", "1 件")):
            row = change_status.locator("dl > div").filter(has_text=label)
            expect(row.locator("dd")).to_have_text(count)
        assert change_status.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            change_status.screenshot(path=screenshots / f"Steward-Jira-{width}.png")
        for number in (7, 8, 12):
            expect(page.get_by_role("link", name=f"#{number} Jira（新しいタブ）")).to_have_attribute(
                "href", f"https://tracking.invalid/browse/DEMO-{number}")
            transition_note = page.locator(".jobs tr").filter(has=page.get_by_text(f"#{number}", exact=True)).locator(".case-transition")
            expect(transition_note).to_contain_text("未反映です" if number == 12 else "再送しないでください")
            assert transition_note.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            if screenshots and number == 12:
                transition_note.screenshot(path=screenshots / f"Steward-Jira-Case-{width}.png")
        jira_state = "limited"
        refresh.click()
        expect(change_status.locator("dd")).to_have_text(["1 件", "0 件"])
        expect(change_status).not_to_contain_text("新しい進捗記録と承認")
        expect(page.get_by_role("link", name="#8 Jira（新しいタブ）")).to_have_count(0)
        expect(page.get_by_role("link", name="#12 Jira（新しいタブ）")).to_have_count(0)
        expect(page.locator(".case-transition")).to_have_count(1)
        jira_state = "finished"
        refresh.click()
        expect(jira).to_contain_text("次回待ち")
        expect(change_status).to_have_count(0)
        expect(intake).to_be_visible()
        expect(page.locator(".case-transition")).to_have_count(0)
        expect(page_link).to_be_visible()
        expect(notes.locator("li").first).to_be_hidden()
        expect(jira).to_contain_text("処理あり")
        expect(toggle).to_contain_text("要確認 5 件")
        expect(toggle).not_to_contain_text("うち長時間")
        expect(jira).not_to_contain_text("再実行の前に")
        jira_state = "recent"
        expect(posts).to_contain_text("未確定の予約なし")
        expect(posts.locator("p.attention")).to_have_count(0)
        expect(toggle).not_to_contain_text("Discord 投稿 ·")
        expect(toggle).to_contain_text("Discord 受信結果が未確認")
        capacity = "capacityLow"
        post_state = "dispatching"
        refresh.click()
        expect(toggle).to_contain_text("QA 保管先 · 残量わずか")
        expect(toggle).to_contain_text("Discord 投稿 · 送信中の記録あり")
        capacity = None
        toggle.press("Space")
        expect(monitors.locator("ul")).not_to_be_visible()
        expect(page.get_by_text("クローズ受領待ち", exact=True)).to_be_visible()
        if width == 320:
            refusal = page.locator(".row").filter(has_text="Discord · 一時停止")
            expect(refusal).to_contain_text("拒否 · 権限不足")
            expect(refusal).not_to_contain_text("private-fixture")
            assert refusal.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if page.get_by_role("button", name=re.compile("^(すべて見る|履歴を開く)")).count():
            page.get_by_role("button", name=re.compile("^(すべて見る|履歴を開く)")).click()
        history = page.locator(".row").filter(has=page.get_by_text("#10", exact=True))
        expect(history.filter(has_text="クローズを決定")).to_have_count(1)
        expect(history.filter(has_text="クローズを決定")).to_be_visible()
        waiting = page.locator(".metrics > div").filter(has_text="着手待ち")
        expect(waiting.locator("b")).to_have_text("0")
        closing = page.locator(".jobs tr").filter(has=page.get_by_text("#10", exact=True))
        expect(closing).to_contain_text("クローズ受領待ち")
        expect(closing.locator(".followup-notice")).to_have_text("GitHub の開閉状態を確認してください。")
        transition = closing.locator(".transition-guide")
        expect(transition.locator("p")).to_be_hidden()
        before_check = len(commands)
        transition.locator("summary").focus()
        page.keyboard.press("Enter")
        expect(transition.locator("p")).to_be_visible()
        expect(transition).to_contain_text("再送せず")
        expect(transition).to_contain_text("変更履歴と Bot の案内コメント")
        assert closing.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        assert transition.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            transition.screenshot(path=screenshots / f"Steward-Transition-{width}.png")
        transition.locator("summary").click()
        expect(transition.locator("p")).to_be_hidden()
        assert len(commands) == before_check
        for number, message in (("#13", "追記 2 件の終了通知待ち"),
                                ("#14", "追記 2 件と終了記録が一致しません。GitHub の履歴を確認してください。")):
            early = page.locator(".jobs tr").filter(has=page.get_by_text(number, exact=True))
            if number == "#13":
                expect(early).to_contain_text("開閉の確認待ち")
                expect(early).not_to_contain_text("着手待ち")
            expect(early.locator(".followup-notice")).to_have_text(message)
            expect(early.locator(".followup-notice")).to_be_visible()
            expect(early).not_to_contain_text("終了後の追記を確認してください")
            assert early.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        qa = page.locator(".jobs tr").filter(has=page.get_by_text("#11", exact=True))
        expect(qa.locator(".qa-wait")).to_have_text("QA・必須 CI の実行計画を確認できません")
        guide = qa.locator(".qa-guide")
        assert len(guide_requests) == (1 if width == 390 else 0)
        expect(guide.locator("p")).to_be_hidden()
        guide.locator("summary").click()
        expect(guide.locator("p")).to_be_visible()
        expect(guide).to_contain_text("実行番号・試行番号")
        expect(guide).to_contain_text("片方に再実行があれば旧合格は使えません")
        assert guide.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        assert qa.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            qa.screenshot(path=screenshots / f"Steward-QA-{width}.png")
        guide.locator("summary").press("Enter")
        expect(guide.locator("p")).to_be_hidden()
        merge = page.locator(".jobs tr").filter(has=page.get_by_text("#23", exact=True))
        expect(page.locator(".metrics > div").filter(has_text="QA・レビュー・完了確認待ち").locator("b")).to_have_text("2")
        expect(merge).to_contain_text("完了確認待ち")
        expect(merge).not_to_contain_text("レビュー待ち")
        expect(merge.locator(".qa-wait")).to_have_text("マージの証拠を確認できません")
        merge.locator("summary").click()
        expect(merge.locator(".qa-guide p")).to_contain_text("マージ時点の担当者の権限")
        expect(merge.locator(".qa-guide p")).to_contain_text("第2親は検証した PR の先端")
        assert merge.locator(".qa-guide p").evaluate("""p => {
            const range = document.createRange();
            range.selectNodeContents(p);
            const lines = [...range.getClientRects()].filter(r => r.width > 0);
            const em = parseFloat(getComputedStyle(p).fontSize);
            return lines.length > 0 && lines.every(r => r.width >= 4 * em);
        }""")
        assert merge.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            merge.screenshot(path=screenshots / f"Steward-Merge-{width}.png")
        merge.locator("summary").press("Enter")
        expect(merge.locator(".qa-guide p")).to_be_hidden()
        stopped = page.locator(".jobs tr").filter(has=page.get_by_text("#12", exact=True))
        expect(stopped.locator(".workspace-stop")).to_have_text("作業環境の設定が承認内容と一致しません")
        assert stopped.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        expect(page.get_by_text("再照合待ち", exact=True)).to_be_visible()
        expect(page.get_by_text(re.compile("UTC 以降"))).to_be_visible()
        if width == 1366:
            expect(page.get_by_text(re.compile("^判定フォームを読み込めません")).first).to_be_visible()
            expect(page.get_by_role("button", name=re.compile("一時停止"))).to_be_enabled()
            expect(page.get_by_role("combobox", name="#900001 再開理由")).to_have_count(0)
            page.reload()
            expect(page.get_by_role("heading", name="作業キュー", exact=True)).to_be_visible()
            assert not commands
        page.get_by_role("button", name="月別集計を開く").click()
        if width == 320:
            expect(page.get_by_text(re.compile("月別集計の表示を読み込めません"))).to_be_visible()
            expect(page.get_by_role("button", name=re.compile("一時停止"))).to_be_enabled()
            page.get_by_role("button", name="月別集計を閉じる").click()
            page.reload()
            page.get_by_role("button", name="月別集計を開く").click()
        expect(page.get_by_text("対象なし", exact=True)).to_be_visible()
        expect(page.get_by_role("button", name="翌月")).to_be_disabled()
        expect(page.get_by_text("0 / 10 件", exact=True)).to_be_visible()
        page.get_by_role("button", name="前月").click()
        expect(page.get_by_text("0 / 0 件", exact=True)).to_be_visible()
        later = page.get_by_role("checkbox", name="再開理由と回帰に翌月以降の判定・訂正を含める")
        later.check()
        expect(later).to_be_checked()
        page.get_by_role("button", name="今月に戻る").click()
        expect(later).to_have_count(0)
        expect(page.get_by_text("0 / 10 件", exact=True)).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.get_by_role("button", name="月別集計を閉じる").click()
        expect(page.get_by_role("button", name="月別集計を開く")).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        expect(page.get_by_role("button", name=re.compile("緊急停止"))).to_be_disabled()
        pause = page.get_by_role("button", name=re.compile("一時停止"))
        # Reject only the attempted command. A read must re-evaluate current grants.
        faults.append(lambda r: r.fulfill(status=403))
        pause.click()
        expect(page.get_by_text(re.compile("操作が拒否されました"))).to_be_visible()
        expect(page.get_by_role("button", name="ログアウト")).to_be_visible()
        assert len(commands) == 1
        # First interruption never reaches the server. The emergency path is
        # exercised separately. No earlier ID may starve the next receipt.
        capacity = "capacityLow"
        jira_state = "limited"
        refresh.click()
        expect(change_status).to_be_visible()
        capacity = None
        faults.append(lambda r: r.abort())
        pause.click()
        expect(page.get_by_role("alert")).to_contain_text("操作結果が不明")
        expect(intake).to_have_count(0)
        expect(change_status).to_have_count(0)
        expect(page.locator(".case-transition")).to_have_count(0)
        jira_state = "recent"
        expect(page.locator(".qa-wait")).to_have_count(0)
        expect(page.locator(".followup-notice")).to_have_count(0)
        expect(page_link).to_have_count(0)
        expect(notes).to_have_count(0)
        expect(measurement).to_have_count(0)
        expect(page.get_by_role("heading", name=re.compile("作業環境の使用量"))).to_have_count(0)
        expect(page.locator(".resources")).to_have_count(0)
        refresh.click()
        expect(page.get_by_role("alert")).to_contain_text("未確認 1 件")

        expect(measurement).to_be_visible()
        expect(intake).to_be_visible()

        def drop_after_commit(route):
            assert route.fetch().status == 200
            route.abort()

        faults.append(drop_after_commit)
        pause.click()
        expect(page.get_by_role("alert")).to_contain_text("操作結果が不明")
        page.reload()
        expect(page.get_by_text("一時停止中", exact=True)).to_be_visible()
        expect(page.locator(".row").filter(has_text="管理画面 · 一時停止").first).to_contain_text("実行")
        refresh.click()
        expect(page.get_by_text(re.compile("一時停止は実行済み"))).to_be_visible()
        expect(page.get_by_role("alert")).to_contain_text("未確認 1 件")
        assert len(commands) == 3
        page.get_by_role("button", name=re.compile("再開")).click()
        expect(page.get_by_text("稼働中", exact=True)).to_be_visible()
        def drop_denial(route):
            headers = {**route.request.headers, "x-steward-revision": "888888"}
            assert route.fetch(headers=headers).status == 409
            route.abort()

        before = len(commands)
        faults.append(drop_denial)
        pause.click()
        expect(page.get_by_role("alert")).to_contain_text("操作結果が不明")
        page.reload()
        expect(page.get_by_role("alert")).to_contain_text("未確認 2 件")
        refresh.click()
        receipt = page.get_by_text(re.compile("一時停止は拒否されました（確認後に状態が変更）"))
        expect(receipt).to_be_visible()
        expect(page.get_by_text("稼働中", exact=True)).to_be_visible()
        assert len(commands) == before + 1
        assert receipt.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            receipt.screenshot(path=screenshots / f"Steward-Denial-{width}.png")
        reason = page.get_by_role("combobox", name="#900001 再開理由")
        if not reason.count():
            page.get_by_role("button", name=re.compile("^(すべて見る|履歴を開く)")).click()
        choice, label = {320: ("recurrence", "再発"), 390: ("other", "その他"),
                         1366: ("misclassification", "誤判定")}[width]
        reason.select_option(choice)
        page.get_by_role("button", name="記録する" if width == 320 else "訂正する", exact=True).click()
        expect(page.get_by_text("再開理由 " + label, exact=True)).to_be_visible()
        page.reload()
        expect(page.get_by_role("heading", name="作業キュー", exact=True)).to_be_visible()
        if not reason.count():
            page.get_by_role("button", name=re.compile("^(すべて見る|履歴を開く)")).click()
        expect(page.get_by_text("再開理由 " + label, exact=True)).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        panel = page.get_by_role("region", name="#7 互換性の判断")
        expect(panel).to_be_visible()
        expect(panel.get_by_text("影響　旧版で読み込むには変換が必要になる")).to_be_visible()
        submit = panel.get_by_role("button", name="判断を記録する")
        expect(submit).to_be_disabled()
        radio = panel.get_by_role("radio").first
        radio.focus()
        radio.press("Space")
        expect(radio).to_be_checked()
        note = panel.get_by_role("textbox", name="判断の理由")
        note.fill("検証" * 60)
        expect(panel.get_by_role("alert")).to_be_visible()
        note.fill("旧版との共用を維持する")
        expect(submit).to_be_disabled()
        panel.get_by_role("checkbox").check()
        note.fill("判断\u2028理由")
        expect(panel.get_by_role("alert")).to_contain_text("使用できない文字")
        expect(submit).to_be_disabled()
        note.fill("旧版との共用を維持する")
        expect(submit).to_be_enabled()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        if width == 1366:
            before = len(commands)
            faults.append(drop_after_commit)
            submit.click()
            expect(page.get_by_role("alert")).to_contain_text("操作結果が不明")
            page.reload()
            expect(page.get_by_role("heading", name="作業キュー", exact=True)).to_be_visible()
            expect(panel).to_have_count(0)
            resumed = page.locator(".jobs tr").filter(has=page.get_by_text("#7", exact=True))
            expect(resumed).to_contain_text("着手待ち")
            expect(waiting.locator("b")).to_have_text("1")
            assert len(commands) == before + 1
        retry = page.get_by_role("region", name="#8 再試行の判断")
        expect(retry).to_be_visible()
        expect(retry.get_by_text("実行環境の変更（記録 42）")).to_be_visible()
        action = retry.get_by_role("button", name="再試行を記録する")
        assert action.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        explanation = retry.get_by_role("textbox", name="再試行の理由")
        explanation.fill("短縮を確認")
        expect(action).to_be_disabled()
        retry.get_by_role("checkbox").press("Space")
        explanation.fill("   ")
        expect(action).to_be_disabled()
        explanation.fill("検証" * 60)
        expect(retry.get_by_role("alert")).to_be_visible()
        expect(action).to_be_disabled()
        explanation.fill("起動時間が制限内に収まるため")
        expect(action).to_be_enabled()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        if width == 1366:
            before = len(commands)
            faults.append(drop_after_commit)
            action.click()
            expect(page.get_by_role("alert")).to_contain_text("操作結果が不明")
            page.reload()
            expect(page.get_by_role("heading", name="作業キュー", exact=True)).to_be_visible()
            expect(retry).to_have_count(0)
            retried = page.locator(".jobs tr").filter(has=page.get_by_text("#8", exact=True))
            expect(retried).to_contain_text("着手待ち")
            expect(resumed).to_contain_text("着手待ち")
            expect(waiting.locator("b")).to_have_text("2")
            assert len(commands) == before + 1
        followup = page.locator(".jobs tr").filter(has=page.get_by_text("#9", exact=True))
        pending = followup.get_by_text("終了後の追記を確認してください", exact=True)
        if width == 320:
            expect(pending).to_be_visible()
            assert followup.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        proposal = page.get_by_role("form", name="#9 再開提案")
        if width == 320:
            page.get_by_text("#9 の再開提案", exact=True).click()
            expect(proposal).to_be_visible()
            before = len(commands)
            propose = proposal.get_by_role("button", name="提案を記録する")
            propose.click()
            assert len(commands) == before
            proposal.get_by_role("combobox").select_option("additional-info")
            faults.append(drop_after_commit)
            propose.click()
            expect(page.get_by_role("alert")).to_contain_text("操作結果が不明")
            page.reload()
            assert len(commands) == before + 1
        expect(proposal).to_contain_text("再開提案を記録済み")
        expect(pending).to_have_count(0)
        expect(proposal).to_contain_text("担当者がクローズ済み")
        human_job = page.locator(".jobs tr").filter(has=page.get_by_text("#9", exact=True))
        expect(human_job.get_by_text("担当者がクローズ", exact=True)).to_be_visible()
        expect(human_job).not_to_contain_text("human-closed")
        expect(proposal.get_by_role("button")).to_have_count(0)
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.get_by_role("button", name="ログアウト").click()
        expect(login).to_be_visible()
        expect(intake).to_have_count(0)
        page.reload()
        expect(login).to_be_visible()
        assert not errors and not faults
    finally:
        context.close()


def interrupt_acknowledgment(page, base):
    writes = []
    def lose_receipt(route):
        if route.request.method != "POST":
            return route.continue_()
        writes.append(1)
        assert route.fetch().status == 200
        route.abort()
    page.route(base + "/api", lose_receipt)
    return writes, lose_receipt


def exercise_hours(page, base, screenshots):
    panel = page.get_by_role("region", name="週次工数")
    panel.locator("summary").click()
    start = panel.get_by_label("週の開始日")
    submit = panel.get_by_role("button", name="工数を登録する")
    start.fill("2026-01-07")
    expect(panel).to_contain_text("登録と重なります")
    expect(submit).to_be_disabled()
    start.fill("2026-01-29")
    for name, value in zip(["調査", "レビュー", "手直し", "AI 監督", "研究開発", "リリース"],
                           [60, 30, 10, 0, 150, 50]):
        panel.get_by_label(name + "（分）", exact=True).fill(str(value))
    expect(submit).to_be_disabled()
    confirm = panel.get_by_role("checkbox")
    confirm.check()
    expect(submit).to_be_enabled()
    panel.get_by_label("AI 監督（分）").fill("")
    expect(confirm).not_to_be_checked()
    expect(confirm).to_be_disabled()
    panel.get_by_label("AI 監督（分）").fill("0")
    confirm.check()
    for width in (320, 390, 1366):
        page.set_viewport_size({"width": width, "height": 900})
        assert panel.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        if screenshots:
            panel.locator("form").screenshot(path=screenshots / f"Steward-Hours-Form-{width}.png")

    writes, lose_receipt = interrupt_acknowledgment(page, base)
    submit.click()
    expect(page.get_by_role("alert").filter(has_text="操作結果が不明")).to_be_visible()
    page.reload()
    expect(page.get_by_text(re.compile("週次工数の登録は実行済み"))).to_be_visible()
    expect(panel.locator("summary")).to_contain_text("3 週分")
    panel.locator("summary").click()
    expect(panel.locator(".weekly-stats")).to_have_count(0)
    panel.get_by_label("登録済みの週").select_option("2026-01-29")
    expect(panel.locator(".weekly-record")).to_contain_text("調査60 分")
    expect(panel.locator(".weekly-record")).to_contain_text("AI 監督0 分")
    panel.get_by_label("導入前の最初の週").select_option("2026-01-01")
    expect(panel.locator(".weekly-stats")).to_have_count(0)
    panel.get_by_label("導入後の最初の週").select_option("2026-01-29")
    expect(panel.locator(".weekly-stats")).to_contain_text("差 -120 分")
    expect(panel.locator(".weekly-stats")).to_contain_text("差 +100 分")
    panel.get_by_label("導入前の最後の週").select_option("2026-01-15")
    expect(panel.get_by_role("alert")).to_contain_text("未登録の週")
    expect(panel.locator(".weekly-stats")).to_have_count(0)
    panel.get_by_label("導入前の最後の週").select_option("2026-01-01")
    for width in (320, 390, 1366):
        page.set_viewport_size({"width": width, "height": 900})
        assert panel.evaluate("(e) => e.scrollWidth <= e.clientWidth")
        if screenshots:
            panel.screenshot(path=screenshots / f"Steward-Hours-{width}.png")
    assert writes == [1]
    page.unroute(base + "/api", lose_receipt)
    # Directory changes between filling out the form and committing it.
    start.fill("2026-02-05")
    for field in panel.locator("form input[inputmode=numeric]").all():
        field.fill("17")
    panel.get_by_role("checkbox").check()
    def revoke(route):
        return route.continue_(headers={**route.request.headers, "X-Fixture-Hours": "revoke"})
    page.route(base + "/api", revoke)
    with page.expect_response(lambda r: r.url == base + "/api" and r.request.method == "POST") as result:
        submit.click()
    assert result.value.status == 403
    expect(page.get_by_text(re.compile("操作が拒否されました"))).to_be_visible()
    expect(panel).to_have_count(0)
    expect(page.get_by_role("button", name=re.compile("緊急停止$"))).to_be_enabled()
    page.reload()
    expect(page.get_by_role("heading", name="作業キュー", exact=True)).to_be_visible()
    expect(panel).to_have_count(0)
    page.unroute(base + "/api", revoke)
    print("Chromium", "Weekly totals, coverage, lost receipt and permission change OK")


def exercise_retirement(browser, root, command, screenshots=None):
    process = subprocess.Popen(command + ["--retirement"], cwd=root,
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    context = browser.new_context(locale="ja-JP", timezone_id="Asia/Tokyo", service_workers="block")
    try:
        base = process.stdout.readline().strip()
        assert re.fullmatch(r"http://127[.]0[.]0[.]1:[0-9]+", base)
        def retirement_route(route):
            url = route.request.url
            if not url.startswith(base + "/"):
                return route.abort()
            return route.continue_()

        context.route("**/*", retirement_route)
        context.route(base + "/assets/HistoryPanels-*", lambda route: route.abort(), times=1)
        context.route(base + "/assets/PublicationStatus-*", lambda route: route.abort(), times=1)
        context.route(base + "/assets/QuotaReport-*", lambda route: route.abort(), times=1)
        context.route(base + "/assets/Flow-*", lambda route: route.abort(), times=1)
        context.route(base + "/assets/Outcomes-*", lambda route: route.abort(), times=1)
        page = context.new_page()
        page.goto(base)
        page.get_by_role("button", name="Google でログイン").click()
        job = page.locator(".jobs tr").filter(has=page.get_by_text("#15", exact=True))
        slots = page.locator(".metrics > div").filter(has_text="作業枠").locator("b")
        resume = page.get_by_role("button", name=re.compile("再開$"))
        emergency = page.get_by_role("button", name=re.compile("緊急停止$"))
        expect(job).to_contain_text("終了確認中")
        storage_toggle = page.locator("details.monitor-report summary")
        expect(storage_toggle).to_contain_text("QA 保管先 · 測定不能")
        storage_toggle.click()
        expect(page.get_by_text(re.compile("保管先と測定権限を確認"))).to_be_visible()
        storage_toggle.click()
        expect(page.get_by_text(re.compile("^処理履歴を読み込めません"))).to_be_visible()
        expect(page.get_by_text(re.compile("^操作履歴を読み込めません"))).to_be_visible()
        expect(page.get_by_text(re.compile("^掲載状況を読み込めません"))).to_be_visible()
        expect(page.get_by_text(re.compile("^契約枠の表示を読み込めません"))).to_be_visible()
        expect(page.get_by_text(re.compile("^滞留とレビュー待ちの集計を読み込めません"))).to_be_visible()
        expect(page.get_by_text(re.compile("^月別集計の操作を読み込めません"))).to_be_visible()
        expect(emergency).to_be_enabled()
        emergency.click()
        for width in (320, 390, 1366):
            page.set_viewport_size({"width": width, "height": 900})
            expect(page.get_by_text(re.compile("^作業環境の終了を確認中"))).to_be_visible()
            expect(resume).to_be_disabled()
            expect(slots).to_have_text("1 / 1")
            for label in ["GitHub ブランチの照合待ち 1 件", "GitHub ブランチの未反映確定 1 件"]:
                summary = page.get_by_text(label, exact=True)
                expect(summary).to_be_visible()
                assert summary.evaluate("(e) => e.getBoundingClientRect().right <= innerWidth")
            expect(page.get_by_text("private-decision", exact=False)).to_have_count(0)
            expect(page.get_by_text("Floorp/branch/", exact=False)).to_have_count(0)
            expect(job.locator(".workspace-stop")).to_contain_text("終了・削除の証明を確認できませんでした")
            expect(job).not_to_contain_text("private-stop")
            quota_job = page.locator(".jobs tr").filter(has=page.get_by_text("#20", exact=True))
            expect(quota_job).to_contain_text("中断")
            pending = quota_job.locator(".quota-pending")
            expect(pending).to_contain_text("契約枠の復活を確認後、案件の再開判断が必要です")
            assert quota_job.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            if screenshots:
                pending.screenshot(path=screenshots / f"Steward-Quota-Hold-{width}.png")
            dispatch = page.locator(".jobs tr").filter(has=page.get_by_text("#24", exact=True))
            expect(dispatch.locator(".workspace-stop")).to_have_text("担当への引き渡しを確認できませんでした")
            expect(dispatch).not_to_contain_text("private-stop")
            expect(page.get_by_role("region", name="#24 作業環境の復旧判断")).to_have_count(0)
            assert dispatch.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            if screenshots:
                dispatch.screenshot(path=screenshots / f"Steward-Dispatch-{width}.png")
            for issue, label in [(16, "担当の準備が時間内に完了しませんでした"),
                                 (17, "担当の作業が時間内に完了しませんでした")]:
                held = page.locator(".jobs tr").filter(has=page.get_by_text(f"#{issue}", exact=True))
                expect(held).to_contain_text("中断")
                expect(held.locator(".workspace-stop")).to_have_text(label)
                expect(held).not_to_contain_text("private-stop")
                assert held.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            assert job.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.reload()
        expect(resume).to_be_disabled()
        delivery = page.get_by_role("group", name="配信の確認が必要な案件")
        expect(delivery).to_contain_text("取り下げ済み")
        expect(delivery.get_by_role("button")).to_have_count(0)
        process.stdin.write("1")
        process.stdin.flush()
        # Wait for the independent worker, never replay a dashboard command.
        for _ in range(10):
            page.get_by_role("button", name="更新", exact=True).click()
            if slots.inner_text() == "0 / 1":
                break
            page.wait_for_timeout(100)
        expect(slots).to_have_text("0 / 1")
        expect(resume).to_be_enabled()
        expect(job.locator(".workspace-stop")).to_have_count(0)
        owner = page.get_by_role("region", name="#21 作業環境の復旧判断")
        expect(owner).to_have_count(0)
        resume.click()
        expect(page.get_by_text("稼働中", exact=True)).to_be_visible()
        expect(slots).to_have_text("0 / 1")
        expect(pending).to_be_visible()
        recovery = page.get_by_role("region", name="#15 緊急停止後の再開判断")
        expect(page.get_by_role("region", name="#20 緊急停止後の再開判断")).to_have_count(0)
        submit = recovery.get_by_role("button", name="再開を記録する")
        expect(submit).to_be_disabled()
        recovery.get_by_label("再開の理由").fill("再開条件を照合済み")
        expect(submit).to_be_disabled()
        recovery.get_by_role("checkbox").check()
        expect(submit).to_be_enabled()
        for width in (320, 390, 1366):
            page.set_viewport_size({"width": width, "height": 900})
            assert recovery.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            assert submit.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            if screenshots:
                recovery.screenshot(path=screenshots / f"Steward-Restart-{width}.png")
        submit.click()
        expect(job).to_contain_text("着手待ち")
        expect(recovery).to_have_count(0)
        page.reload()
        expect(job).to_contain_text("着手待ち")
        expect(pending).to_be_visible()
        expect(slots).to_have_text("0 / 1")
        expect(owner).to_contain_text("前の作業環境は終了・削除済み")
        restore = owner.get_by_role("button", name="再開を記録する")
        expect(restore).to_be_disabled()
        owner.get_by_role("checkbox").check()
        expect(restore).to_be_disabled()
        owner.get_by_label("再開の理由").fill("管理プロセスの復旧と作業記録を確認済み")
        expect(restore).to_be_enabled()
        for width in (320, 390, 1366):
            page.set_viewport_size({"width": width, "height": 900})
            assert owner.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            if screenshots:
                owner.screenshot(path=screenshots / f"Steward-Owner-{width}.png")
        restore.click()
        expect(owner).to_have_count(0)
        page.reload()
        expect(page.locator(".jobs tr").filter(has=page.get_by_text("#21", exact=True))).to_contain_text("着手待ち")
        expect(pending).to_be_visible()
        timed = page.get_by_role("region", name="#16 作業環境の復旧判断")
        expect(timed).to_contain_text("担当の準備が時間内に完了しませんでした")
        expect(timed).to_contain_text("制限時間内に終えられる作業範囲")
        timed.get_by_label("再開の理由").fill("準備手順の分割を確認済み")
        timed.get_by_role("checkbox").check()
        for width in (320, 390, 1366):
            page.set_viewport_size({"width": width, "height": 900})
            assert timed.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            if screenshots:
                timed.screenshot(path=screenshots / f"Steward-Timeout-{width}.png")
        timed.get_by_role("button", name="再開を記録する").click()
        expect(timed).to_have_count(0)
        page.reload()
        expect(page.locator(".jobs tr").filter(has=page.get_by_text("#16", exact=True))).to_contain_text("着手待ち")
        expect(page.get_by_role("region", name="#17 作業環境の復旧判断")).to_contain_text("担当の作業が時間内に完了しませんでした")
        expect(pending).to_be_visible()
        recheck = page.get_by_role("region", name="#22 作業環境の復旧判断")
        expect(recheck).to_contain_text("保存元と復元先、承認の有効期限")
        expect(page.get_by_text("private-condition", exact=False)).to_have_count(0)
        recheck.get_by_label("再開の理由").fill("承認の更新を確認済み")
        recheck.get_by_role("checkbox").check()
        for width in (320, 390, 1366):
            page.set_viewport_size({"width": width, "height": 900})
            assert recheck.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            if screenshots:
                recheck.screenshot(path=screenshots / f"Steward-Recheck-{width}.png")
        recheck.get_by_role("button", name="再開を記録する").click()
        expect(recheck).to_have_count(0)
        page.reload()
        expect(page.locator(".jobs tr").filter(has=page.get_by_text("#22", exact=True))).to_contain_text("着手待ち")
        expect(pending).to_be_visible()
        expect(delivery).to_contain_text("Discord #21")
        expect(delivery).to_contain_text("送信結果の照合待ち")
        expect(delivery).to_contain_text("GitHub #17")
        expect(delivery).not_to_contain_text("private-")
        retry = delivery.get_by_role("button", name="再試行を予約する")
        expect(retry).to_be_disabled()
        delivery.get_by_label("配信を再試行する理由").fill("送信先の復旧を確認")
        expect(retry).to_be_disabled()
        delivery.get_by_role("checkbox").check()
        expect(retry).to_be_enabled()
        for width in (320, 390, 1366):
            page.set_viewport_size({"width": width, "height": 900})
            assert delivery.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            if screenshots:
                delivery.screenshot(path=screenshots / f"Steward-Delivery-{width}.png")
        writes, lose_receipt = interrupt_acknowledgment(page, base)
        retry.click()
        expect(page.get_by_role("alert").filter(has_text="操作結果が不明")).to_be_visible()
        expect(retry).to_have_count(0)
        page.reload()
        expect(page.get_by_text(re.compile("配信の再試行予約は受付済みです。配信結果は別途確認"))).to_be_visible()
        expect(delivery).not_to_contain_text("Discord #21")
        expect(delivery).to_contain_text("Discord #16")
        assert writes == [1]
        page.unroute(base + "/api", lose_receipt)
        expect(delivery).to_contain_text("取り下げ済み")
        expect(delivery.get_by_role("button")).to_have_count(0)
        exercise_hours(page, base, screenshots)
        print(browser.version, "Retirement confirmation and emergency resume OK")
    finally:
        context.close()
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=5)


def exercise_delivery_pages(browser, root, command, screenshots=None):
    process = subprocess.Popen(command + ["--delivery-pages"], cwd=root,
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    context = browser.new_context(locale="ja-JP", timezone_id="Asia/Tokyo", service_workers="block")
    try:
        base = process.stdout.readline().strip()
        assert re.fullmatch(r"http://127[.]0[.]0[.]1:[0-9]+", base)
        context.route("**/*", lambda route: route.continue_() if
                      route.request.url.startswith(base + "/") else route.abort())
        page = context.new_page()
        page.goto(base)
        page.get_by_role("button", name="Google でログイン").click()
        delivery = page.get_by_role("group", name="配信の確認が必要な案件")
        for width in (320, 390, 1366):
            page.set_viewport_size({"width": width, "height": 900})
            expect(delivery.locator(".delivery-item")).to_have_count(25)
            expect(delivery).to_contain_text("Discord #127")
            expect(delivery).not_to_contain_text("Discord #102")
            page.get_by_role("button", name="さらに前の予約").click()
            expect(delivery).to_contain_text("Discord #101")
            expect(delivery).not_to_contain_text("Discord #103")
            page.get_by_role("button", name="更新", exact=True).click()
            expect(delivery).to_contain_text("Discord #102")
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.get_by_role("button", name="最新の予約に戻る").click()
            expect(delivery).to_contain_text("Discord #127")
        monitors = page.locator("details.monitor-report")
        monitors.locator("summary").click()
        ranking_status = monitors.get_by_role("listitem").filter(has_text="自動順位の判定")
        expect(ranking_status).to_contain_text("確認待ちあり")
        expect(ranking_status.get_by_text(re.compile("適用済みの記録は再利用"))).to_be_visible()
        expect(ranking_status).not_to_contain_text("private-ranking")
        for width in (320, 390, 1366):
            page.set_viewport_size({"width": width, "height": 900})
            assert ranking_status.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            if screenshots:
                ranking_status.screenshot(path=screenshots / f"Steward-Ranking-Status-{width}.png")
        monitors.locator("summary").click()
        ranked = page.locator(".jobs tr").filter(has=page.get_by_text("#99", exact=True))
        ranking = ranked.locator("details.ranking")
        ranking.locator("summary").click()
        expect(ranking).to_contain_text("自動順位の根拠 · P1")
        expect(ranking).to_contain_text("合計 8 点")
        expect(ranking.locator("dt")).to_have_count(6)
        expect(ranking).not_to_contain_text("private-ranking")
        for width in (320, 390, 1366):
            page.set_viewport_size({"width": width, "height": 900})
            assert ranking.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            if screenshots:
                ranking.screenshot(path=screenshots / f"Steward-Ranking-{width}.png")
        ranked.get_by_label("#99 優先度").select_option("4")
        expect(ranking).to_have_count(0)
        page.reload()
        expect(ranked.get_by_label("#99 優先度")).to_have_value("4")
        expect(ranking).to_have_count(0)
        print(browser.version, "Delivery pagination, priority evidence and manual override OK")
    finally:
        context.close()
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=5)


def exercise_backlog(browser, root, command, screenshots=None):
    process = subprocess.Popen(command + ["--backlog"], cwd=root,
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    context = browser.new_context(locale="ja-JP", timezone_id="Asia/Tokyo", service_workers="block")
    try:
        base = process.stdout.readline().strip()
        assert re.fullmatch(r"http://127[.]0[.]0[.]1:[0-9]+", base)
        context.route("**/*", lambda route: route.continue_() if
                      route.request.url.startswith(base + "/") else route.abort())
        page = context.new_page()
        page.goto(base)
        page.get_by_role("button", name="Google でログイン").click()
        refresh = page.get_by_role("button", name="更新", exact=True)
        def link(issue):
            return page.locator(f'.jobs a[href="https://github.com/Floorp-Projects/Floorp/issues/{issue}"]')
        for issue in (91, 92, 93, 94):
            expect(link(issue)).to_be_visible()
        inherited = page.locator(".jobs tr").filter(has=page.get_by_text("#93", exact=True)).locator(".discord-handoff")
        expect(inherited).to_contain_text("Discord 引継ぎ台帳")
        expect(inherited).to_contain_text("旧Bot 担当")
        expect(inherited).to_contain_text("返信 2 件")
        for visible in (False, True):
            process.stdin.write("1")
            process.stdin.flush()
            for _ in range(12):
                refresh.click()
                if not link(91).count() and bool(link(92).count()) == visible:
                    break
                page.wait_for_timeout(100)
            for width in (320, 390, 1366):
                page.set_viewport_size({"width": width, "height": 900})
                expect(link(93)).to_be_visible()
                expect(page.get_by_text("#91", exact=True)).to_have_count(0)
                expect(page.get_by_text("#94", exact=True)).to_have_count(0)
                expect(link(94)).to_have_count(0)
                if visible:
                    expect(link(92)).to_be_visible()
                else:
                    expect(page.get_by_text("#92", exact=True)).to_have_count(0)
                expect(page.locator("body")).not_to_contain_text("fixture-content")
                expect(inherited).to_contain_text("Steward 担当")
                expect(inherited).to_contain_text("世代 1")
                expect(inherited).to_contain_text("添付 2 件")
                expect(inherited).to_contain_text("未処理の返信 1 件")
                expect(inherited).to_contain_text("参照数")
                guide = inherited.locator("summary")
                guide.focus()
                page.keyboard.press("Enter")
                expect(inherited.locator("p")).to_be_visible()
                expect(inherited.locator("p")).to_contain_text("送信結果がすべて確定")
                assert inherited.evaluate("(e) => e.scrollWidth <= e.clientWidth")
                if visible and screenshots:
                    inherited.screenshot(path=screenshots / f"Steward-Handoff-Guide-{width}.png")
                guide.click()
                expect(inherited.locator("p")).to_be_hidden()
                expect(inherited).to_contain_text("未処理の依頼 " + ("0" if visible else "1") + " 件")
                assert inherited.evaluate("(e) => e.scrollWidth <= e.clientWidth")
                if visible and screenshots:
                    inherited.screenshot(path=screenshots / f"Steward-Inherited-{width}.png")
                expect(page.locator("body")).not_to_contain_text("fixture-title")
                expect(page.locator("body")).not_to_contain_text("synthetic-classifier")
        expect(link(95)).to_be_visible()
        process.stdin.write("1")
        process.stdin.flush()
        for _ in range(12):
            refresh.click()
            if not link(95).count():
                break
            page.wait_for_timeout(100)
        monitors = page.locator("details.monitor-report")
        toggle = monitors.locator("summary")
        expect(inherited).to_contain_text("引継ぎ記録を確認できません")
        expect(inherited).not_to_contain_text("返信 1 件")
        expect(inherited).to_contain_text("再送や担当変更を保留")
        expect(inherited.locator("summary")).to_have_count(0)
        expect(toggle).to_contain_text("作業中の Issue · 停止・再確認待ち")
        toggle.click()
        active = monitors.get_by_role("listitem").filter(has_text="作業中の Issue 照合")
        for width in (320, 390, 1366):
            page.set_viewport_size({"width": width, "height": 900})
            expect(active).to_contain_text("作業環境の終了を確認")
            expect(page.get_by_text("#95", exact=True)).to_have_count(0)
            expect(link(93)).to_be_visible()
            assert active.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            assert toggle.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            if screenshots:
                active.screenshot(path=screenshots / f"Steward-Active-Issue-{width}.png")
        early_row = page.locator(".jobs tr").filter(has=page.get_by_text("#13", exact=True))
        expect(early_row).to_contain_text("追記 2 件の終了通知待ち")
        for pending in (True, False):
            process.stdin.write("1")
            process.stdin.flush()
            for _ in range(12):
                refresh.click()
                if bool(early_row.count()) != pending:
                    break
                page.wait_for_timeout(100)
            expect(inherited).to_have_count(0)
            if pending:
                expect(early_row).to_have_count(0)
            else:
                expect(early_row).to_contain_text("終了後の追記を確認してください")
                expect(early_row).not_to_contain_text("終了通知待ち")
                for width in (320, 390, 1366):
                    page.set_viewport_size({"width": width, "height": 900})
                    assert early_row.evaluate("(e) => e.scrollWidth <= e.clientWidth")
                    if screenshots:
                        early_row.screenshot(path=screenshots / f"Steward-Closure-Review-{width}.png")
            expect(link(93)).to_be_visible()
            expect(page.locator("body")).not_to_contain_text("fixture-content")
        print(browser.version, "Backlog reapproval, active Issue stop and early comment recovery OK")
    finally:
        context.close()
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=5)


def exercise_workflow(browser, root, command, screenshots):
    process = subprocess.Popen(command + ["--workflow"], cwd=root, stdout=subprocess.PIPE, text=True)
    context = browser.new_context(locale="ja-JP", timezone_id="Asia/Tokyo", service_workers="block")
    try:
        base = process.stdout.readline().strip()
        assert re.fullmatch(r"http://127[.]0[.]0[.]1:[0-9]+", base)
        failed = False
        def dispatch(route):
            req = route.request
            if not req.url.startswith(base + "/"):
                return route.abort()
            if failed and req.url == base + "/api" and req.method == "GET":
                return route.continue_(headers={**req.headers, "X-Fixture-CI": "failed"})
            return route.continue_()
        context.route("**/*", dispatch)
        page = context.new_page()
        page.goto(base)
        page.get_by_role("button", name="Google でログイン").click()
        job = page.locator(".jobs tr").filter(has=page.get_by_text("#88", exact=True))
        qa = job.locator('a[href$="/actions/runs/933/attempts/2"]')
        expect(qa).to_be_visible()
        failed = True
        page.get_by_role("button", name="更新", exact=True).click()
        expect(job).to_contain_text("QA 再確認待ち")
        expect(qa).to_have_count(0)
        expect(job.locator('a[href$="/pull/240"]')).to_be_visible()
        job.locator(".qa-guide summary").click()
        expect(job.locator(".qa-guide p")).to_contain_text("マージを見合わせて")
        for width in (320, 390, 1366):
            page.set_viewport_size({"width": width, "height": 900})
            assert job.evaluate("(e) => e.scrollWidth <= e.clientWidth")
            if screenshots:
                job.screenshot(path=screenshots / f"Steward-Workflow-{width}.png")
        print(browser.version, "Workflow failure suppresses outdated link OK")
    finally:
        context.close()
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=5)


def exercise_private_review(browser, root, command):
    process = subprocess.Popen(command + ["--authority"], cwd=root, stdout=subprocess.PIPE, text=True)
    context = browser.new_context(locale="ja-JP", timezone_id="Asia/Tokyo", service_workers="block")
    try:
        base = process.stdout.readline().strip()
        assert re.fullmatch(r"http://127[.]0[.]0[.]1:[0-9]+", base)
        withdraw = False
        def dispatch(route):
            req = route.request
            if not req.url.startswith(base + "/"):
                return route.abort()
            if withdraw and req.url == base + "/api" and req.method == "GET":
                return route.continue_(headers={**req.headers, "X-Fixture-Review": "withdraw"})
            return route.continue_()
        context.route("**/*", dispatch)
        page = context.new_page()
        page.goto(base)
        page.get_by_role("button", name="Google でログイン").click()
        job = page.locator('.jobs a[href$="/issues/778833"]')
        expect(job).to_be_visible()
        history = page.locator(".row").filter(has=page.get_by_text("#778833", exact=True))
        expect(history.first).to_be_visible()
        expect(page.locator("body")).not_to_contain_text("fixture-private-")
        withdraw = True
        # Lost response, pending private review, then confirmed by the recipient.
        for _ in range(3):
            with page.expect_response(lambda r: r.url == base + "/api" and r.request.method == "GET") as response:
                page.get_by_role("button", name="更新", exact=True).click()
            assert response.value.ok
            payload = response.value.text()
            assert not re.search(r"(?<![0-9])77883[345](?![0-9])", payload)
            for value in ("fixture-private-", "dashboard-approval-fixture", "private_sweeps", "private.example.invalid"):
                assert value not in payload
            expect(job).to_have_count(0)
            expect(history).to_have_count(0)
        expect(page.locator("body")).not_to_contain_text("#778833")
        expect(page.locator('.jobs a[href$="/issues/11"]')).to_be_visible()
        page.reload()
        expect(page.locator('.jobs a[href$="/issues/11"]')).to_be_visible()
        expect(job).to_have_count(0)
        print(browser.version, "Private referral hidden during lost receipt and after acceptance OK")
    finally:
        context.close()
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1],
                        help="Build root containing ui/dist")
    parser.add_argument("--screenshots", type=Path, help="Save synthetic inbox monitor views")
    args = parser.parse_args()
    root = args.root.resolve()
    assert (root / "ui/dist/index.html").is_file()
    fixture = Path(__file__).with_name("dashboard_fixture.ts").resolve()
    with TemporaryDirectory(dir=root) as folder:
        def command(name):
            path = str(Path(folder) / (name + ".sqlite"))
            return ["deno", "run", "--cached-only", "--no-prompt", "--allow-net=127.0.0.1",
                    "--allow-read=ui/dist," + path, "--allow-write=" + path, str(fixture), path]

        run_browser(root, command, args)


def run_browser(root, command, args):
    process = subprocess.Popen(command("main"), cwd=root, stdout=subprocess.PIPE, text=True)
    try:
        base = process.stdout.readline().strip()
        assert re.fullmatch(r"http://127[.]0[.]0[.]1:[0-9]+", base)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True, args=[
                "--disable-background-networking", "--no-first-run", "--disable-sync",
            ])
            for width in (320, 390, 1366):
                exercise(browser, base, width, args.screenshots)
                print(browser.version, width, "Workspace and command recovery OK")
            exercise_workflow(browser, root, command("workflow"), args.screenshots)
            exercise_delivery_pages(browser, root, command("delivery_pages"), args.screenshots)
            exercise_retirement(browser, root, command("retirement"), args.screenshots)
            exercise_backlog(browser, root, command("backlog"), args.screenshots)
            exercise_private_review(browser, root, command("private_review"))
            browser.close()
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=5)


if __name__ == "__main__":
    main()
