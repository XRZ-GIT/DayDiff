"""Run after the production build with Python Playwright and Chromium."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from pathlib import Path

from playwright.sync_api import sync_playwright, expect


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def check(page):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_default_timeout(4000)
    page.goto(f"http://127.0.0.1:{server.server_port}/#/today")
    text = lambda value: page.get_by_text(value, exact=True)
    sheet = page.locator(".sheet")
    dock = page.locator(".today-dock button")

    def close(method="button"):
        expect(sheet).to_be_visible()
        if method == "button":
            sheet.get_by_label("关闭", exact=True).tap()
        elif method == "outside":
            page.touchscreen.tap(15, 25)
        else:
            page.keyboard.press("Escape")
        expect(sheet).to_have_count(0)
        page.wait_for_function("""() => !document.body.hasAttribute('data-scroll-locked')
            && getComputedStyle(document.body).pointerEvents !== 'none'""")

    # First launch, then repeat with the entry module already cached.
    for label in ["排一件事", "先记一笔"]:
        text(label).first.tap()
        close()
    text("跳过引导").tap()
    for method in ["button", "outside", "escape", "button"]:
        for index in [0, 1]:
            dock.nth(index).tap()
            close(method)

    dock.first.tap()
    for mode in ["记一笔", "正在做", "排一件"]:
        sheet.get_by_text(mode, exact=True).tap()
    sheet.get_by_label("事项名称", exact=True).fill("取消的草稿")
    close()
    dock.first.tap()
    expect(sheet.get_by_label("事项名称", exact=True)).to_have_value("")
    text("批量与更多").tap()
    expect(sheet).to_contain_text("一次粘几行")
    close()
    text("记截止事项").tap()
    close()
    text("排第一件事").tap()
    close()
    page.locator(".tabbar a").nth(1).tap()
    text("＋ 有空再做").tap()
    expect(page.get_by_role("button", name="保存", exact=True)).to_be_disabled()
    text("＋ 有空再做").tap()
    page.get_by_role("link", name="设置").tap()
    text("数据与备份").tap()
    text("清空并恢复示例").tap()
    close()
    page.locator(".tabbar a").first.tap()
    dock.first.tap()
    sheet.get_by_label("事项名称", exact=True).fill("重新打开后保存")
    text("放入随时可做").tap()
    expect(sheet).to_have_count(0)
    expect(text("重新打开后保存").first).to_be_visible()
    expect(text("取消的草稿")).to_have_count(0)
    for index in [1, 0]:
        dock.nth(index).tap()
        close()

    dock.first.tap()
    title = sheet.get_by_label("事项名称", exact=True)
    title.fill("模式切换")
    sheet.get_by_text("明天", exact=True).tap()
    sheet.get_by_text("记一笔", exact=True).tap()
    sheet.get_by_text("30 分", exact=True).tap()
    expect(sheet.get_by_text("记下", exact=True)).to_be_enabled()
    sheet.get_by_text("排一件", exact=True).tap()
    expect(sheet.get_by_text("明天", exact=True)).to_have_attribute("aria-pressed", "true")
    close()

    dock.first.tap()
    title.fill("交接材料")
    sheet.get_by_label("开始时间", exact=True).fill("03:50")
    sheet.get_by_text("30 分", exact=True).tap()
    expect(sheet).to_contain_text("跨过日切时间")
    sheet.get_by_text("排进 03:50", exact=True).tap()
    expect(sheet).to_have_count(0)
    page.get_by_text("交接材料", exact=True).last.tap()
    text("调整时段").tap()
    expect(sheet.get_by_text("排进 03:50", exact=True)).to_be_enabled()
    close()

    page.locator(".tabbar a").nth(1).tap()
    text("重新打开后保存").first.tap()
    text("名称、备注与归组").tap()
    note = page.get_by_placeholder("备注、清单或链接")
    note.fill("不要丢失这条草稿")
    text("截止与提醒").tap()
    page.get_by_label("截止日期", exact=True).fill("2030-01-02")
    text("保存截止设置").tap()
    expect(text("截止与提醒已更新").first).to_be_visible()
    expect(note).to_have_value("不要丢失这条草稿")
    page.locator(".tabbar a").nth(1).tap()
    search = page.get_by_role("searchbox")
    search.fill("先前的搜索")
    page.evaluate("location.hash = '#/tasks?filter=' + encodeURIComponent('待跟进')")
    expect(search).to_have_value("")
    search.fill("再次搜索")
    page.evaluate("window.dispatchEvent(new Event('daydiff:tasks-filter'))")
    expect(search).to_have_value("")
    assert not errors, errors
    print("PASS: repeated empty entries, mode switches, other sheets and save after cancellation")


def check_cold_start(page):
    page.clock.set_fixed_time("2026-12-23T01:10:00")
    page.goto(f"http://127.0.0.1:{server.server_port}/#/today")
    page.get_by_text("跳过引导", exact=True).tap()
    page.get_by_role("link", name="设置").tap()
    page.get_by_text("一天怎么算", exact=True).tap()
    cut = page.get_by_role("spinbutton").first
    cut.fill("0")
    cut.blur()
    expect(page.locator(".topbar")).to_contain_text("12/23")
    expect(cut).to_have_value("0")
    page.locator(".tabbar a").first.tap()
    page.reload()
    page.locator(".today-dock button").first.tap()
    title = page.get_by_label("事项名称", exact=True)
    title.fill("未完成的草稿")
    expect(page.locator(".topbar")).to_contain_text("12/23")
    page.evaluate("window.dispatchEvent(new Event('focus'))")
    page.wait_for_timeout(350)
    expect(title).to_have_value("未完成的草稿")
    print("PASS: custom cut hour and draft after cold start")


with ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=Path(__file__).resolve().parents[1] / "dist")) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=pw.chromium.executable_path, headless=True)
            check(browser.new_page(viewport={"width": 360, "height": 800}, is_mobile=True, has_touch=True))
            check_cold_start(browser.new_page(viewport={"width": 360, "height": 800}, is_mobile=True, has_touch=True))
            browser.close()
    finally:
        server.shutdown()
