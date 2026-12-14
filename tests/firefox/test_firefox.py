#!/usr/bin/env python3
"""Real Firefox end-to-end test for Vimium C Screenshots (MV2).

Verifies native LinkHints element screenshot (`ys`), clipped element inside `overflow: hidden`,
viewport screenshot (`yV`), full-page stitched screenshot (`yS`), Escape cancellation, and normal
Vimium C keys (`j`, `gg`) under a strict Content-Security-Policy.
"""
import glob
import io
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import Image
from selenium import webdriver
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support.ui import WebDriverWait

ELEMENT_PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><title>Element screenshot test</title>
<style>
  html, body { margin: 0; padding: 0; background: #fff; }
  #spacer { height: 220px; }
  #elem {
    width: 500px; height: 1400px; margin-left: 60px; padding-top: 44px; box-sizing: border-box;
    border: 4px solid rgb(0, 0, 0);
    background: linear-gradient(to bottom,
      rgb(250, 220, 0) 0px, rgb(250, 220, 0) 36px,
      rgb(0, 128, 255) 36px, rgb(0, 128, 255) 1364px,
      rgb(0, 200, 120) 1364px, rgb(0, 200, 120) 1400px);
  }
  #fixed { position: fixed; top: 0; left: 0; width: 100%; height: 40px; background: rgb(220, 0, 0); z-index: 50; }
</style></head>
<body>
  <div id="spacer"></div>
  <article id="elem" aria-label="target">Tall target element</article>
  <div id="fixed"></div>
</body></html>"""

CLIPPED_PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><title>Clipped element test</title>
<style>
  html, body { margin: 0; padding: 0; background: #fff; }
  #wrap { width: 300px; height: 180px; margin: 60px 0 0 80px; overflow: hidden; }
  #clipped { width: 450px; height: 320px; background: rgb(180, 80, 220); color: transparent; }
</style></head>
<body>
  <div id="wrap"><article id="clipped">Clipped card</article></div>
</body></html>"""

FULL_PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><title>Full page screenshot test</title>
<style>
  html, body { margin: 0; padding: 0; background: #fff; }
  #fixed { position: fixed; top: 0; left: 0; width: 100%; height: 40px; background: rgb(220, 0, 0); z-index: 50; }
  #top { height: 1200px; background: rgb(240, 244, 248); padding-top: 60px; box-sizing: border-box; }
  #wide { width: 2200px; height: 160px; background: rgb(40, 160, 220); }
  #footer { width: 2200px; height: 600px; background: rgb(0, 180, 90); }
</style></head>
<body>
  <div id="fixed"></div>
  <div id="top"><p>Scrollable page content</p></div>
  <div id="wide"></div>
  <div id="footer"></div>
</body></html>"""


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        pages = {
            "/element": ELEMENT_PAGE,
            "/clipped": CLIPPED_PAGE,
            "/full": FULL_PAGE,
            "/": FULL_PAGE,
        }
        html = pages.get(self.path.split("?", 1)[0])
        if html is None:
            self.send_error(404)
            return
        body = html.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Security-Policy", "default-src 'self' 'unsafe-inline'")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def clipboard_clear():
    try:
        subprocess.run(["xclip", "-selection", "clipboard", "-i"], input=b" ",
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        pass


def clipboard_png():
    try:
        proc = subprocess.run(["xclip", "-selection", "clipboard", "-t", "image/png", "-o"],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    data = proc.stdout
    return data if proc.returncode == 0 and data[:8] == b"\x89PNG\r\n\x1a\n" else None


def wait_clipboard(timeout=35):
    deadline = time.time() + timeout
    while time.time() < deadline:
        data = clipboard_png()
        if data:
            return data
        time.sleep(0.12)
    raise AssertionError("no image/png in the system clipboard")


def press(driver, keys, gap=0.08):
    for key in keys:
        ActionChains(driver).send_keys(key).perform()
        time.sleep(gap)


def decode_png(data):
    image = Image.open(io.BytesIO(data)).convert("RGBA")
    os.makedirs(os.path.join("tests", "firefox", "out"), exist_ok=True)
    with open(os.path.join("tests", "firefox", "out", "last.png"), "wb") as f:
        f.write(data)
    flat = Image.alpha_composite(Image.new("RGBA", image.size, (255, 255, 255, 255)), image).convert("RGB")
    return image.size, flat


def near(actual, expected, tolerance, label):
    if abs(actual - expected) > tolerance:
        raise AssertionError("%s: expected %s +/- %s, got %s" % (label, expected, tolerance, actual))


def color_near(pixel, expected, tolerance, label):
    for i in range(3):
        if abs(pixel[i] - expected[i]) > tolerance:
            raise AssertionError("%s: expected rgb%s, got rgb%s" % (label, expected, pixel[:3]))


def red_rows(image):
    width, height = image.size
    rows = []
    for y in range(0, min(height, 240), max(1, height // 400)):
        red = 0
        for x in range(0, min(width, 600), max(1, width // 120)):
            r, g, b = image.getpixel((x, y))[:3]
            if r > 180 and g < 90 and b < 90:
                red += 1
        if red > 20:
            rows.append(y)
    return rows


def open_page(driver, url):
    driver.get(url)
    WebDriverWait(driver, 20).until(lambda d: d.execute_script("return document.readyState") == "complete")
    driver.find_element(By.TAG_NAME, "body").click()
    time.sleep(0.5)


def test_viewport(driver, origin):
    open_page(driver, origin + "/full")
    clipboard_clear()
    press(driver, ["y", "V"])
    data = wait_clipboard()
    (width, height), _ = decode_png(data)
    vw, vh = driver.execute_script("return [window.innerWidth, window.innerHeight]")
    near(width, vw, 40, "viewport width")
    near(height, vh, 40, "viewport height")
    print("   viewport:", width, "x", height)


def test_element(driver, origin):
    open_page(driver, origin + "/element")
    clipboard_clear()
    press(driver, ["y", "s"])
    time.sleep(0.35)
    assert not driver.execute_script("return !!document.getElementById('vimium-c-screenshot-ui')"), \
        "must use native Vimium C LinkHints UI"
    press(driver, ["s"])
    data = wait_clipboard()
    (width, height), image = decode_png(data)
    near(width, 500, 5, "element width")
    near(height, 1400, 5, "element height")
    color_near(image.getpixel((24, 16)), (250, 220, 0), 35, "element top band")
    color_near(image.getpixel((width // 2, height // 2)), (0, 128, 255), 35, "element middle")
    color_near(image.getpixel((width // 2, height - 16)), (0, 200, 120), 35, "element bottom band")
    print("   element:", width, "x", height)


def test_clipped_element(driver, origin):
    open_page(driver, origin + "/clipped")
    clipboard_clear()
    press(driver, ["y", "s"])
    time.sleep(0.35)
    press(driver, ["s"])
    data = wait_clipboard()
    (width, height), image = decode_png(data)
    near(width, 300, 5, "clipped width")
    near(height, 180, 5, "clipped height")
    color_near(image.getpixel((width // 2, height // 2)), (180, 80, 220), 35, "clipped color")
    print("   clipped:", width, "x", height)


def test_full_page(driver, origin):
    open_page(driver, origin + "/full")
    clipboard_clear()
    press(driver, ["y", "S"])
    data = wait_clipboard(timeout=45)
    (width, height), image = decode_png(data)
    dw, dh = driver.execute_script(
        "return [Math.max(document.documentElement.scrollWidth, document.documentElement.clientWidth),"
        " Math.max(document.documentElement.scrollHeight, document.documentElement.clientHeight)]"
    )
    near(width, dw, 6, "full page width")
    near(height, dh, 6, "full page height")
    color_near(image.getpixel((100, height - 16)), (0, 180, 90), 35, "full page footer")
    color_near(image.getpixel((width - 30, height - 16)), (0, 180, 90), 35, "full page right footer")
    rows = red_rows(image)
    assert rows, "fixed header captured at top"
    assert max(rows) < 65, "fixed header not repeated down the page"
    print("   full page:", width, "x", height)


def test_escape_and_normal_keys(driver, origin):
    open_page(driver, origin + "/full")
    clipboard_clear()
    press(driver, ["y", "s"])
    time.sleep(0.3)
    press(driver, [Keys.ESCAPE])
    time.sleep(0.5)
    assert clipboard_png() is None, "Esc cancels ys without copying"

    press(driver, ["j"])
    time.sleep(0.4)
    assert driver.execute_script("return window.scrollY") > 0, "j still scrolls"
    press(driver, ["g", "g"])
    time.sleep(0.4)
    assert driver.execute_script("return window.scrollY") == 0, "gg still scrolls to top"


def main():
    xpi = os.environ.get("EXT_XPI") or (glob.glob("vimium_c-*-firefox-*.zip") + [""])[0]
    if not xpi or not os.path.exists(xpi):
        raise SystemExit("extension XPI not found; run npm run mv2-ff first")
    firefox = os.environ.get("FIREFOX_BIN")
    if not firefox or not os.path.exists(firefox):
        raise SystemExit("FIREFOX_BIN is not set to a Firefox executable")

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = "http://127.0.0.1:%d" % server.server_address[1]

    options = webdriver.FirefoxOptions()
    options.binary_location = firefox
    options.set_preference("xpinstall.signatures.required", False)
    options.set_preference("extensions.autoDisableScopes", 0)
    options.set_preference("browser.shell.checkDefaultBrowser", False)
    options.set_preference("browser.startup.page", 0)
    options.set_preference("dom.disable_open_during_load", False)

    driver = webdriver.Firefox(options=options)
    try:
        driver.set_window_size(1280, 1000)
        driver.set_window_position(0, 0)
        addon = driver.install_addon(os.path.abspath(xpi), temporary=True)
        print("installed", addon)
        driver.switch_to.new_window("tab")
        open_page(driver, origin + "/full")
        try:
            listing = subprocess.run(["wmctrl", "-l"], capture_output=True, text=True, timeout=10).stdout
            for line in listing.splitlines():
                if "Mozilla Firefox" in line or "Screenshot" in line:
                    subprocess.run(["wmctrl", "-i", "-a", line.split()[0]], timeout=10)
                    break
        except Exception as exc:
            print("wmctrl failed:", exc)

        print("1. viewport screenshot (yV)")
        test_viewport(driver, origin)
        print("2. element screenshot (ys -> s)")
        test_element(driver, origin)
        print("3. clipped element inside overflow:hidden (ys -> s)")
        test_clipped_element(driver, origin)
        print("4. full page screenshot (yS)")
        test_full_page(driver, origin)
        print("5. Escape & normal Vimium keys (j, gg)")
        test_escape_and_normal_keys(driver, origin)
    finally:
        driver.quit()
        server.shutdown()
    print("all Firefox screenshot checks passed")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("FAILED:", exc, file=sys.stderr)
        raise
