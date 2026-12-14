/**
 * Honest real-browser end-to-end tests for Vimium C Screenshots (Chromium MV3).
 *
 * Unlike page-permission shortcuts, this suite:
 *  - does NOT grant clipboard-read/write permissions to the test page origin,
 *  - serves every test page with a strict Content-Security-Policy blocking `fetch("data:...")`,
 *  - verifies real system clipboard PNGs via `xclip`,
 *  - verifies that no foreign screenshot Shadow DOM is injected (native Vimium C LinkHints only).
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");
const { execFileSync } = require("node:child_process");
const { PNG } = require("pngjs");

const EXT_PATH = path.resolve(process.env.EXT_PATH || "dist");
const OUT_DIR = path.resolve(process.env.OUT_DIR || "tests/e2e/out");

const ELEMENT_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Element screenshot test</title>
<style>
  html, body { margin: 0; padding: 0; background: #fff; }
  #spacer { height: 220px; }
  #elem {
    width: 500px; height: 1500px; margin-left: 60px; padding-top: 44px; box-sizing: border-box;
    border: 4px solid rgb(0, 0, 0);
    background: linear-gradient(to bottom,
      rgb(250, 220, 0) 0px, rgb(250, 220, 0) 36px,
      rgb(0, 128, 255) 36px, rgb(0, 128, 255) 1464px,
      rgb(0, 200, 120) 1464px, rgb(0, 200, 120) 1500px);
  }
  #fixed { position: fixed; top: 0; left: 0; width: 100%; height: 40px; background: rgb(220, 0, 0); z-index: 50; }
</style></head>
<body>
  <div id="spacer"></div>
  <article id="elem" aria-label="target">Tall target element</article>
  <div id="fixed"></div>
</body></html>`;

const CLIPPED_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Clipped element test</title>
<style>
  html, body { margin: 0; padding: 0; background: #fff; }
  #wrap { width: 300px; height: 180px; margin: 60px 0 0 80px; overflow: hidden; }
  #clipped { width: 450px; height: 320px; background: rgb(180, 80, 220); color: transparent; }
</style></head>
<body>
  <div id="wrap"><article id="clipped">Clipped card</article></div>
</body></html>`;

const FULL_PAGE = `<!doctype html>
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
</body></html>`;

const server = http.createServer((req, res) => {
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'self' 'unsafe-inline'",
  };
  if (req.url === "/element") {
    res.writeHead(200, headers);
    res.end(ELEMENT_PAGE);
  } else if (req.url === "/clipped") {
    res.writeHead(200, headers);
    res.end(CLIPPED_PAGE);
  } else if (req.url === "/full" || req.url === "/") {
    res.writeHead(200, headers);
    res.end(FULL_PAGE);
  } else {
    res.writeHead(404);
    res.end("not found");
  }
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function launch(deviceScaleFactor = 1) {
  const userDataDir = fs.mkdtempSync("/tmp/vcs-e2e-");
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    deviceScaleFactor,
    viewport: { width: 1200, height: 800 },
    acceptDownloads: false,
    args: [
      `--disable-extensions-except=${EXT_PATH}`,
      `--load-extension=${EXT_PATH}`,
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      "--force-color-profile=srgb",
    ],
  });
  // Intentionally NO context.grantPermissions for clipboard: the extension must work without it!
  const page = context.pages()[0] || await context.newPage();
  page.on("console", (msg) => {
    if (msg.type() === "error" || msg.type() === "warning") {
      console.log("[page]", msg.type(), msg.text());
    }
  });
  page.on("pageerror", (err) => console.log("[pageerror]", err && err.message || err));
  context.on("serviceworker", (sw) => {
    sw.on("console", (msg) => console.log("[sw]", msg.type(), msg.text()));
  });
  for (const sw of context.serviceWorkers()) {
    sw.on("console", (msg) => console.log("[sw]", msg.type(), msg.text()));
  }
  return { context, page };
}

function clearClipboard() {
  try {
    execFileSync("xclip", ["-selection", "clipboard", "-i"], {
      input: Buffer.from(" "),
      timeout: 5000,
      stdio: ["pipe", "ignore", "ignore"],
    });
  } catch { /* ignore */ }
}

function readClipboardImage() {
  let buffer;
  try {
    buffer = execFileSync("xclip", ["-selection", "clipboard", "-t", "image/png", "-o"],
        { timeout: 8000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch { return null; }
  if (!buffer || buffer.length < 24 || buffer[0] !== 0x89 || buffer.toString("ascii", 1, 4) !== "PNG") {
    return null;
  }
  let png;
  try { png = PNG.sync.read(buffer); } catch { return null; }
  const pixel = (x, y) => {
    const px = Math.max(0, Math.min(png.width - 1, Math.round(x)));
    const py = Math.max(0, Math.min(png.height - 1, Math.round(y)));
    const i = (png.width * py + px) << 2;
    return [png.data[i], png.data[i + 1], png.data[i + 2], png.data[i + 3]];
  };
  const redRows = [];
  const step = Math.max(1, Math.round(png.height / 400));
  for (let y = 0; y < Math.min(png.height, 240); y += step) {
    let red = 0;
    for (let x = 0; x < Math.min(png.width, 600); x += Math.max(1, Math.round(png.width / 120))) {
      const d = pixel(x, y);
      if (d[0] > 180 && d[1] < 90 && d[2] < 90) { red++; }
    }
    if (red > 20) { redRows.push(y); }
  }
  fs.writeFileSync(path.join(OUT_DIR, "last-clipboard.png"), buffer);
  return {
    width: png.width,
    height: png.height,
    redRows,
    topBand: pixel(24, 16),
    middle: pixel(png.width / 2, png.height / 2),
    bottom: pixel(png.width / 2, png.height - 16),
    rightBottom: pixel(png.width - 20, png.height - 20),
  };
}

async function waitForClipboardImage(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const image = readClipboardImage();
    if (image) { return image; }
    await delay(120);
  }
  throw new Error("the extension did not copy a PNG image to the clipboard");
}

const near = (actual, expected, tolerance, label) => {
  assert.ok(Math.abs(actual - expected) <= tolerance,
      `${label}: expected ${expected} +/- ${tolerance}, got ${actual}`);
};

const colorNear = (actual, expected, tolerance, label) => {
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= tolerance,
        `${label}: expected rgb(${expected.join(",")}), got rgb(${actual.slice(0, 3).join(",")})`);
  }
};

function focusX11Window() {
  try {
    const list = execFileSync("wmctrl", ["-l"], { encoding: "utf8", timeout: 5000 });
    for (const line of list.split("\n")) {
      if (line.includes("Chromium") || line.includes("Chrome") || line.includes("screenshot test") || line.includes("Clipped")) {
        execFileSync("wmctrl", ["-i", "-a", line.split(/\s+/)[0]], { timeout: 5000 });
        break;
      }
    }
  } catch { /* wmctrl optional outside Linux X11 */ }
}

async function openAndFocus(page, url) {
  await page.goto(url, { waitUntil: "load" });
  focusX11Window();
  await page.bringToFront();
  await page.mouse.click(10, 10);
  await delay(400);
}

async function testElement(page, origin) {
  await openAndFocus(page, origin + "/element");
  clearClipboard();
  await page.keyboard.press("y");
  await delay(80);
  await page.keyboard.press("s");
  await delay(300);

  // Confirm we use native Vimium C UI, NOT a custom #vimium-c-screenshot-ui Shadow DOM
  const hasForeignUI = await page.evaluate(() => !!document.getElementById("vimium-c-screenshot-ui"));
  assert.equal(hasForeignUI, false, "must use native Vimium C LinkHints UI");

  // First hint ("s") targets #elem
  await page.keyboard.press("s");
  const image = await waitForClipboardImage();
  const info = await page.evaluate(() => {
    const r = document.getElementById("elem").getBoundingClientRect();
    return { w: r.width, h: r.height, dpr: window.devicePixelRatio };
  });
  const scale = image.width / info.w;
  near(image.height / info.h, scale, 0.03, "element aspect scale");
  assert.ok(Math.abs(scale - 1) <= 0.03 || Math.abs(scale - info.dpr) <= 0.03,
      `element scale must be 1x or ${info.dpr}x, got ${scale}`);
  colorNear(image.topBand, [250, 220, 0], 35, "element top band");
  colorNear(image.middle, [0, 128, 255], 30, "element middle");
  colorNear(image.bottom, [0, 200, 120], 35, "element bottom band");
  return image;
}

async function testClippedElement(page, origin) {
  await openAndFocus(page, origin + "/clipped");
  clearClipboard();
  await page.keyboard.press("y");
  await delay(80);
  await page.keyboard.press("s");
  await delay(300);
  await page.keyboard.press("s");
  const image = await waitForClipboardImage();
  const info = await page.evaluate(() => ({ dpr: window.devicePixelRatio }));
  const scale = image.width / 300;
  near(image.height / 180, scale, 0.05, "clipped element aspect");
  assert.ok(Math.abs(scale - 1) <= 0.05 || Math.abs(scale - info.dpr) <= 0.05,
      `clipped element scale must be 1x or ${info.dpr}x, got ${scale}`);
  colorNear(image.middle, [180, 80, 220], 30, "clipped element color");
  return image;
}

async function testViewport(page, origin) {
  await openAndFocus(page, origin + "/full");
  clearClipboard();
  await page.keyboard.press("y");
  await delay(80);
  await page.keyboard.press("V");
  const image = await waitForClipboardImage();
  const info = await page.evaluate(() => ({
    vw: window.innerWidth, vh: window.innerHeight, dpr: window.devicePixelRatio,
  }));
  const scale = image.width / info.vw;
  near(image.height / info.vh, scale, 0.05, "viewport aspect");
  assert.ok(Math.abs(scale - 1) <= 0.05 || Math.abs(scale - info.dpr) <= 0.05,
      `viewport scale must be 1x or ${info.dpr}x, got ${scale}`);
  return image;
}

async function testFullPage(page, origin) {
  await openAndFocus(page, origin + "/full");
  clearClipboard();
  await page.keyboard.press("y");
  await delay(80);
  await page.keyboard.press("S");
  const image = await waitForClipboardImage(45000);
  const info = await page.evaluate(() => ({
    dw: Math.max(document.documentElement.scrollWidth, document.documentElement.clientWidth),
    dh: Math.max(document.documentElement.scrollHeight, document.documentElement.clientHeight),
    dpr: window.devicePixelRatio,
  }));
  const scale = image.width / info.dw;
  near(image.height / info.dh, scale, 0.04, "full page aspect");
  colorNear(image.bottom, [0, 180, 90], 25, "full page footer");
  colorNear(image.rightBottom, [0, 180, 90], 25, "full page right footer");
  assert.ok(image.redRows.length > 0, "fixed header captured once at top");
  assert.ok(Math.max(...image.redRows) < 60 * Math.max(1, scale), "fixed header not repeated");
  return image;
}

async function testEscapeAndNormalKeys(page, origin) {
  await openAndFocus(page, origin + "/full");
  clearClipboard();
  await page.keyboard.press("y");
  await delay(80);
  await page.keyboard.press("s");
  await delay(250);
  await page.keyboard.press("Escape");
  await delay(500);
  assert.equal(readClipboardImage(), null, "Esc cancels ys without copying");

  await page.keyboard.press("j");
  await delay(400);
  const y = await page.evaluate(() => window.scrollY);
  assert.ok(y > 0, "j still scrolls normally");
  await page.keyboard.press("g");
  await delay(60);
  await page.keyboard.press("g");
  await delay(400);
  assert.equal(await page.evaluate(() => window.scrollY), 0, "gg still scrolls to top");
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  console.log("serving", origin, "extension:", EXT_PATH);

  const { context, page } = await launch(1);
  try {
    console.log("1. viewport screenshot (yV) with strict CSP & no page clipboard permission");
    const vpShot = await testViewport(page, origin);
    console.log("   ", vpShot.width, "x", vpShot.height);

    console.log("2. element screenshot (ys -> s)");
    const elShot = await testElement(page, origin);
    console.log("   ", elShot.width, "x", elShot.height);

    console.log("3. clipped element inside overflow:hidden (ys -> s)");
    const clipShot = await testClippedElement(page, origin);
    console.log("   ", clipShot.width, "x", clipShot.height);

    console.log("4. full page screenshot (yS)");
    const fullShot = await testFullPage(page, origin);
    console.log("   ", fullShot.width, "x", fullShot.height);

    console.log("5. Escape cancellation & normal Vimium keys (j, gg)");
    await testEscapeAndNormalKeys(page, origin);
  } catch (err) {
    await page.screenshot({ path: path.join(OUT_DIR, "failure.png") }).catch(() => {});
    throw err;
  } finally {
    await context.close();
  }

  server.close();
  console.log("all Chromium screenshot E2E checks passed");
}

main().catch((err) => {
  console.error(err && err.stack || err);
  server.close();
  process.exitCode = 1;
});
