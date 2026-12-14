/**
 * Native keyboard-only screenshot capture for Vimium C Screenshots.
 *
 * Element selection (`ys`) runs through Vimium C's native LinkHints (`HintMode.SCREENSHOT`),
 * preserving Vimium C's exact UI, themes, custom CSS, keyboard layouts, and filter/alphabet engines.
 * This module handles page preparation, per-axis clipping, tile scrolling, and talking to the
 * background page over Vimium C's native port protocol (`kFgReq.screenshot`).
 */
import { clearTimeout_, isTop, max_, min_, OnFirefox, timeout_ } from "../lib/utils"
import { getMappedKey, isEscape_, removeHandler_, replaceOrSuppressMost_ } from "../lib/keyboard_utils"
import {
  docEl_unsafe_, GetParent_unsafe_, getComputedStyle_, htmlTag_, isHTML_, rAF_, removeEl_s
} from "../lib/dom_utils"
import { planTiles } from "../lib/screenshot_geometry"
import { hudHide, hudTip } from "./hud"
import { post_, send_ } from "./port"

interface SavedVisibility {
  el: HTMLElement
  value: string
  priority: string
}

interface CaptureEnv {
  style: HTMLStyleElement
  scrollX: number
  scrollY: number
  fixed: SavedVisibility[]
  hidden: boolean
}

const MAX_TILES = 400
const SKIP_FIXED_TAGS = " script style meta link br hr option template noscript path g defs clipPath "

const CAPTURE_STYLE = `
html, body { scrollbar-width: none !important; scroll-snap-type: none !important; }
html::-webkit-scrollbar, body::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none !important; }
html { scroll-behavior: auto !important; overflow-anchor: none !important; }
*, *::before, *::after {
  animation-play-state: paused !important;
  transition-property: none !important;
  caret-color: transparent !important;
}
`

let captureBusy = false
let captureAborted = false
let activeEnv: CaptureEnv | null = null

const delay = (ms: number): Promise<void> => new Promise<void>(resolve => {
  timeout_((): void => { resolve() }, ms)
})

const nextFrame = (): Promise<void> => new Promise<void>(resolve => {
  const fallback = timeout_((): void => { resolve() }, 250)
  rAF_((): void => {
    clearTimeout_(fallback)
    resolve()
  })
})

const settle = async (): Promise<void> => {
  await nextFrame()
  await nextFrame()
  await delay(OnFirefox ? 120 : 35)
}

const sendShotReq = (req: ScreenshotNS.Req): Promise<ScreenshotNS.Res> => new Promise<ScreenshotNS.Res>(resolve => {
  let done = false
  const finish = (res: ScreenshotNS.Res): void => {
    if (done) { return }
    done = true
    clearTimeout_(timer)
    resolve(res)
  }
  const timer = timeout_((): void => { finish({ ok: 0, e: "Capture timed out" }) }, 30_000)
  try {
    send_(kFgReq.screenshot, req, (res): void => {
      finish(res || { ok: 0, e: "No response from background" })
    })
  } catch {
    finish({ ok: 0, e: "Extension port disconnected" })
  }
})

const injectCaptureStyle = (): HTMLStyleElement => {
  const style = document.createElement("style")
  style.textContent = CAPTURE_STYLE
  ;(document.head || docEl_unsafe_()!).appendChild(style)
  return style
}

const collectFixed = (except: Element | null): SavedVisibility[] => {
  const out: SavedVisibility[] = []
  const body = document.body
  if (!body) { return out }
  const nodes = body.getElementsByTagName("*")
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i] as HTMLElement
    const tag = htmlTag_(el)
    if (!tag || SKIP_FIXED_TAGS.includes(" " + tag + " ")) { continue }
    if (except && (except === el || except.contains(el) || el.contains(except))) { continue }
    const style = getComputedStyle_(el)
    const pos = style.position
    if (pos !== "fixed" && pos !== "sticky") { continue }
    if (style.display === "none" || style.visibility === "hidden") { continue }
    out.push({
      el,
      value: el.style.getPropertyValue("visibility"),
      priority: el.style.getPropertyPriority("visibility"),
    })
  }
  return out
}

const hideFixed = (env: CaptureEnv): void => {
  if (env.hidden) { return }
  for (let i = 0; i < env.fixed.length; i++) {
    env.fixed[i].el.style.setProperty("visibility", "hidden", "important")
  }
  env.hidden = true
}

const restoreEnv = (): void => {
  const env = activeEnv
  activeEnv = null
  if (!env) { return }
  try {
    window.scrollTo(env.scrollX, env.scrollY)
  } catch { /* page may be unloading */ }
  for (let i = 0; i < env.fixed.length; i++) {
    const saved = env.fixed[i]
    if (saved.value) {
      saved.el.style.setProperty("visibility", saved.value, saved.priority)
    } else {
      saved.el.style.removeProperty("visibility")
    }
  }
  env.hidden = false
  removeEl_s(env.style)
}

const onPageHide = (): void => {
  captureAborted = true
  restoreEnv()
}

const onCaptureKey = (event: HandlerNS.Event): HandlerResult => {
  const key = getMappedKey(event, kModeId.Link)
  if (isEscape_(key) && !captureAborted) {
    captureAborted = true
    hudTip(kTip.raw, 1, "Cancelling screenshot…")
  }
  return HandlerResult.Prevent
}

const getDocSize = (): { dw: number; dh: number; vw: number; vh: number } => {
  const docEl = docEl_unsafe_()!
  const body = document.body
  const vw = window.innerWidth, vh = window.innerHeight
  const dw = max_(docEl.scrollWidth, docEl.clientWidth, body ? body.scrollWidth : 0, vw)
  const dh = max_(docEl.scrollHeight, docEl.clientHeight, body ? body.scrollHeight : 0, vh)
  return { dw, dh, vw, vh }
}

const isFixedPosition = (el: Element): "fixed" | "sticky" | "" => {
  for (let p: Element | null = el; p && p !== document.documentElement
      ; p = GetParent_unsafe_(p, PNType.DirectElement) as Element | null) {
    const pos = getComputedStyle_(p).position
    if (pos === "fixed") { return "fixed" }
    if (pos === "sticky") { return "sticky" }
  }
  return ""
}

const isClipOverflow = (val: string | null): boolean =>
  val === "hidden" || val === "clip" || val === "auto" || val === "scroll"

/**
 * Computes the capturable document-space rectangle of `el`, respecting per-axis ancestor overflow
 * clipping so elements inside `overflow-x: hidden` or scrollable containers are cropped cleanly
 * instead of failing.
 */
const measureElementRect = (el: Element): { rect: ScreenshotNS.Rect; fixed: boolean } | null => {
  const r = el.getBoundingClientRect()
  let left = r.left, top = r.top, right = r.right, bottom = r.bottom
  for (let p = GetParent_unsafe_(el, PNType.DirectElement) as Element | null; p
      && p !== document.body && p !== document.documentElement
      ; p = GetParent_unsafe_(p, PNType.DirectElement) as Element | null) {
    const st = getComputedStyle_(p)
    const clipX = isClipOverflow(st.overflowX)
    const clipY = isClipOverflow(st.overflowY)
    if (!clipX && !clipY) { continue }
    const pr = p.getBoundingClientRect()
    if (clipX) {
      const pLeft = pr.left + p.clientLeft
      left = max_(left, pLeft)
      right = min_(right, pLeft + p.clientWidth)
    }
    if (clipY) {
      const pTop = pr.top + p.clientTop
      top = max_(top, pTop)
      bottom = min_(bottom, pTop + p.clientHeight)
    }
  }
  const posKind = isFixedPosition(el)
  const { dw, dh, vw, vh } = getDocSize()
  const inViewport = left >= -1 && top >= -1 && right <= vw + 1 && bottom <= vh + 1
  const fixed = posKind === "fixed" || (posKind === "sticky" && inViewport)
  if (fixed) {
    left = max_(0, left)
    top = max_(0, top)
    right = min_(vw, right)
    bottom = min_(vh, bottom)
  }
  let x = left + window.scrollX
  let y = top + window.scrollY
  let x2 = right + window.scrollX
  let y2 = bottom + window.scrollY
  if (!fixed) {
    x = max_(0, x)
    y = max_(0, y)
    x2 = min_(dw, x2)
    y2 = min_(dh, y2)
  }
  const w = x2 - x, h = y2 - y
  if (w < 1 || h < 1) { return null }
  return { rect: { x, y, w, h }, fixed }
}

const reportResult = (res: ScreenshotNS.Res | null, aborted: boolean): void => {
  if (aborted) {
    hudTip(kTip.raw, 2, "Screenshot cancelled")
  } else if (res && res.ok) {
    hudTip(kTip.raw, 2, `Copied screenshot (${res.w || 0}×${res.h || 0})`)
  } else {
    const msg = res && res.e || "unknown error"
    console.warn("[vimium-c-screenshots] capture failed:", msg)
    hudTip(kTip.raw, 2, "Screenshot failed: " + msg)
  }
}

const runViewportCapture = async (): Promise<void> => {
  if (captureBusy) { return }
  captureBusy = true
  captureAborted = false
  replaceOrSuppressMost_(kHandler.screenshot, onCaptureKey)
  hudHide(TimerType.noTimer)
  try {
    await settle()
    if (captureAborted) {
      reportResult(null, true)
      return
    }
    const res = await sendShotReq({ t: "v" })
    reportResult(res, captureAborted)
  } finally {
    removeHandler_(kHandler.screenshot)
    captureBusy = false
    captureAborted = false
  }
}

const runStitchedCapture = async (mode: "element" | "full", targetEl: Element | null): Promise<void> => {
  if (captureBusy) { return }
  captureBusy = true
  captureAborted = false
  replaceOrSuppressMost_(kHandler.screenshot, onCaptureKey)
  window.addEventListener("pagehide", onPageHide, true)
  hudHide(TimerType.noTimer)
  let sessionStarted = false
  let finalRes: ScreenshotNS.Res | null = null
  try {
    const style = injectCaptureStyle()
    const env: CaptureEnv = {
      style,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      fixed: [],
      hidden: false,
    }
    activeEnv = env
    await settle()
    if (captureAborted) { return }

    const docSize = getDocSize()
    let rect: ScreenshotNS.Rect
    let isFixed = false
    if (mode === "element") {
      if (!targetEl || !targetEl.isConnected) {
        finalRes = { ok: 0, e: "Element is no longer on the page" }
        return
      }
      const measured = measureElementRect(targetEl)
      if (!measured) {
        finalRes = { ok: 0, e: "Element is not visible" }
        return
      }
      rect = measured.rect
      isFixed = measured.fixed
      env.fixed = collectFixed(targetEl)
    } else {
      if (docSize.dw < 1 || docSize.dh < 1) {
        finalRes = { ok: 0, e: "Nothing to capture" }
        return
      }
      rect = { x: 0, y: 0, w: docSize.dw, h: docSize.dh }
      env.fixed = collectFixed(null)
    }

    const tiles = isFixed
      ? [{ x: window.scrollX, y: window.scrollY }]
      : planTiles(rect, { w: docSize.vw, h: docSize.vh }
          , max_(0, docSize.dw - docSize.vw), max_(0, docSize.dh - docSize.vh), MAX_TILES)
    if (!tiles || !tiles.length) {
      finalRes = { ok: 0, e: `Screenshot too large (>${MAX_TILES} tiles)` }
      return
    }

    for (let i = 0; i < tiles.length; i++) {
      if (captureAborted) { break }
      if (mode === "element" || i > 0) {
        hideFixed(env)
      }
      if (!isFixed) {
        window.scrollTo(tiles[i].x, tiles[i].y)
      }
      await settle()
      if (captureAborted) { break }
      const curVw = window.innerWidth, curVh = window.innerHeight
      sessionStarted = true
      const tileRes = await sendShotReq({
        t: "t",
        i,
        r: i === 0 ? rect : undefined,
        x: window.scrollX,
        y: window.scrollY,
        vw: curVw,
        vh: curVh,
      })
      if (!tileRes.ok) {
        finalRes = tileRes
        break
      }
    }

    // Restore page visuals & scroll before copying to clipboard so the page feels responsive immediately.
    restoreEnv()

    if (captureAborted) {
      sessionStarted && void sendShotReq({ t: "a" })
      return
    }
    if (finalRes && !finalRes.ok) {
      sessionStarted && void sendShotReq({ t: "a" })
      return
    }
    finalRes = await sendShotReq({ t: "f" })
  } finally {
    restoreEnv()
    window.removeEventListener("pagehide", onPageHide, true)
    removeHandler_(kHandler.screenshot)
    const aborted = captureAborted
    captureBusy = false
    captureAborted = false
    reportResult(finalRes, aborted)
  }
}

export const captureElement = (el: Element): void => {
  if (!isHTML_() || !isTop) { return }
  void runStitchedCapture("element", el)
}

export const activate = (options: CmdOptions[kFgCmd.screenshot] & SafeObject): void => {
  if (!isTop) {
    post_({ H: kFgReq.gotoMainFrame, f: 0, c: kFgCmd.screenshot, n: 1, a: options as OptionsWithForce })
    return
  }
  if (!isHTML_()) { return }
  if (options.m === "viewport") {
    void runViewportCapture()
  } else {
    void runStitchedCapture("full", null)
  }
}
