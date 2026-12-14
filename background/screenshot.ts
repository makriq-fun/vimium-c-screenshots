/**
 * Background screenshot capture, canvas stitching and clipboard copy for Vimium C Screenshots.
 *
 * Uses Vimium C's native port RPC (`kFgReq.screenshot`), native `tabsGet`/`Tabs_.captureVisibleTab`,
 * and Vimium C's proven `handleImageUrl` clipboard pipeline (`browser.clipboard.setImageData` on
 * Firefox/Zen and extension-origin `tee.html` on Chrome MV3).
 */
import { Q_, runtimeError_, Tabs_, tabsGet, tabsUpdate, Windows_ } from "./browser"
import { handleImageUrl } from "./frame_commands"
import { sendResponse } from "./ports"
import { OnChrome, OnFirefox, set_cPort, set_curTabId_ } from "./store"

/** Firefox's canvas limit is 32767x32767; keep a conservative pixel budget to avoid OOM. */
const MAX_SIDE = 32767
const MAX_PIXELS = 64_000_000
/** Chrome enforces MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND (= 2/sec); pace calls safely. */
const CHROME_CAPTURE_GAP = 560

declare function createImageBitmap(blob: Blob): Promise<ImageBitmap>

interface Canvas2DLike {
  drawImage(image: ImageBitmap, dx: number, dy: number): void
}

interface OffscreenCanvasLike {
  width: number
  height: number
  getContext(id: "2d"): Canvas2DLike | null
  convertToBlob(options?: { type: string }): Promise<Blob>
}

declare var OffscreenCanvas: { new (w: number, h: number): OffscreenCanvasLike } | undefined

interface ShotCanvas {
  ctx: Canvas2DLike
  w: number
  h: number
  toBlob: () => Promise<Blob | null>
}

interface CaptureSession {
  canvas: ShotCanvas
  rect: ScreenshotNS.Rect
  scaleX: number
  scaleY: number
  windowId: number
  cleanupListener: () => void
  port: Port
}

const sessions = new Map<number, CaptureSession>()
let lastCaptureAt = 0

const delay = (ms: number): Promise<void> => new Promise(resolve => { setTimeout((): void => { resolve() }, ms) })

const errMsg = (err: unknown): string =>
  err instanceof Error ? err.message : typeof err === "string" ? err : "" + err

const dropSession = (tabId: number): void => {
  const s = sessions.get(tabId)
  if (!s) { return }
  sessions.delete(tabId)
  try { s.port.onDisconnect.removeListener(s.cleanupListener) } catch { /* ignore */ }
}

const makeCanvas = (width: number, height: number): ShotCanvas | null => {
  try {
    const doc = (globalThis as MaybeWithWindow).document
    if (doc && doc.createElement) {
      const el = doc.createElement("canvas")
      el.width = width; el.height = height
      const ctx = el.getContext("2d")
      if (!ctx) { return null }
      return {
        ctx: ctx as unknown as Canvas2DLike,
        w: width,
        h: height,
        toBlob: () => new Promise<Blob | null>(resolve => { el.toBlob(resolve, "image/png") }),
      }
    }
    if (typeof OffscreenCanvas === "function") {
      const el = new OffscreenCanvas(width, height)
      const ctx = el.getContext("2d")
      if (!ctx) { return null }
      return {
        ctx,
        w: width,
        h: height,
        toBlob: () => el.convertToBlob({ type: "image/png" }).then(blob => blob, () => null),
      }
    }
  } catch { /* canvas allocation failed */ }
  return null
}

const resolveWindowId = async (tabId: number): Promise<number> => {
  const tab = tabId >= 0 ? await Q_(tabsGet, tabId) : null
  if (tab && !tab.active) {
    await Q_(tabsUpdate, tabId, { active: true })
  }
  return tab && typeof tab.windowId === "number" ? tab.windowId : Windows_.WINDOW_ID_CURRENT
}

const captureVisible = async (windowId: number): Promise<{ url: string | null; err: string }> => {
  if (OnChrome) {
    const wait = CHROME_CAPTURE_GAP - (Date.now() - lastCaptureAt)
    if (wait > 0) { await delay(wait) }
  }
  lastCaptureAt = Date.now()
  if (OnFirefox) {
    const capture = Tabs_.captureVisibleTab as unknown as
        ((wndId: number, options: { format: string }) => Promise<string>)
    return capture.call(Tabs_, windowId, { format: "png" })
        .then(url => ({ url: url || null, err: url ? "" : "Empty capture" })
            , err => ({ url: null, err: errMsg(err) }))
  }
  return new Promise(resolve => {
    try {
      Tabs_.captureVisibleTab(windowId, { format: "png" }, (url: string) => {
        const err = runtimeError_()
        if (err || !url) {
          resolve({ url: null, err: err && err.message || "Capture failed" })
        } else {
          resolve({ url, err: "" })
        }
        return err
      })
    } catch (err) {
      resolve({ url: null, err: errMsg(err) })
    }
  })
}

const decodeDataUrl = async (url: string): Promise<ImageBitmap> => {
  const blob = await (await fetch(url as `data:${string}`)).blob()
  return await createImageBitmap(blob)
}

const copyPng = (port: Port, url: `data:${string}` | "", blob: Blob | null): Promise<boolean> =>
  new Promise<boolean>(resolve => {
    set_cPort(port)
    port.s.tabId_ >= 0 && set_curTabId_(port.s.tabId_)
    handleImageUrl(url, blob, kTeeTask.CopyImage, (ok: BOOL | boolean): void => {
      resolve(!!ok)
    }, "screenshot.png", "")
  })

const handleViewport = async (port: Port): Promise<ScreenshotNS.Res> => {
  const windowId = await resolveWindowId(port.s.tabId_)
  const cap = await captureVisible(windowId)
  if (!cap.url) { return { ok: 0, e: cap.err || "Browser refused to capture tab" } }
  let w = 0, h = 0
  try {
    const bmp = await decodeDataUrl(cap.url)
    w = bmp.width; h = bmp.height
    bmp.close()
  } catch (err) {
    return { ok: 0, e: "Failed to decode capture: " + errMsg(err) }
  }
  const copied = await copyPng(port, cap.url as `data:${string}`, null)
  return copied ? { ok: 1, w, h } : { ok: 0, e: "Failed to copy image to clipboard" }
}

const handleTile = async (req: ScreenshotNS.Req, port: Port): Promise<ScreenshotNS.Res> => {
  const tabId = port.s.tabId_
  if (tabId < 0) { return { ok: 0, e: "This tab cannot be captured" } }
  const isFirst = !req.i
  let session: CaptureSession | undefined
  let windowId: number
  if (isFirst) {
    dropSession(tabId)
    if (!req.r || !(req.r.w > 0) || !(req.r.h > 0) || !(req.vw! > 0) || !(req.vh! > 0)) {
      return { ok: 0, e: "Invalid capture geometry" }
    }
    windowId = await resolveWindowId(tabId)
  } else {
    session = sessions.get(tabId)
    if (!session) { return { ok: 0, e: "Capture session expired" } }
    windowId = session.windowId
  }

  const cap = await captureVisible(windowId)
  if (!cap.url) {
    dropSession(tabId)
    return { ok: 0, e: cap.err || "Browser refused to capture tab" }
  }
  let bmp: ImageBitmap
  try {
    bmp = await decodeDataUrl(cap.url)
  } catch (err) {
    dropSession(tabId)
    return { ok: 0, e: "Failed to decode capture: " + errMsg(err) }
  }

  try {
    if (isFirst) {
      const rect = req.r!
      const scaleX = bmp.width / req.vw!
      const scaleY = bmp.height / req.vh!
      const outW = Math.max(1, Math.round(rect.w * scaleX))
      const outH = Math.max(1, Math.round(rect.h * scaleY))
      if (outW > MAX_SIDE || outH > MAX_SIDE || outW * outH > MAX_PIXELS) {
        return { ok: 0, e: `Screenshot too large (${outW}×${outH})` }
      }
      const canvas = makeCanvas(outW, outH)
      if (!canvas) { return { ok: 0, e: "Not enough memory for canvas" } }
      const cleanupListener = (): void => { dropSession(tabId) }
      port.onDisconnect.addListener(cleanupListener)
      session = { canvas, rect, scaleX, scaleY, windowId, cleanupListener, port }
      sessions.set(tabId, session)
    } else {
      if (Math.abs(bmp.width - Math.round(req.vw! * session!.scaleX)) > 2
          || Math.abs(bmp.height - Math.round(req.vh! * session!.scaleY)) > 2) {
        dropSession(tabId)
        return { ok: 0, e: "Page zoom changed while capturing" }
      }
    }
    const dx = Math.round((req.x! - session!.rect.x) * session!.scaleX)
    const dy = Math.round((req.y! - session!.rect.y) * session!.scaleY)
    session!.canvas.ctx.drawImage(bmp, dx, dy)
    return { ok: 1 }
  } finally {
    bmp.close()
  }
}

const handleFinish = async (port: Port): Promise<ScreenshotNS.Res> => {
  const tabId = port.s.tabId_
  const session = sessions.get(tabId)
  dropSession(tabId)
  if (!session) { return { ok: 0, e: "Capture session missing" } }
  const blob = await session.canvas.toBlob()
  if (!blob) { return { ok: 0, e: "Failed to encode PNG" } }
  const copied = await copyPng(port, "", blob)
  return copied ? { ok: 1, w: session.canvas.w, h: session.canvas.h }
      : { ok: 0, e: "Failed to copy image to clipboard" }
}

export const handleScreenshotReq = (req: FgReqWithRes[kFgReq.screenshot], port: Port, msgId: number): Port => {
  const run = async (): Promise<ScreenshotNS.Res> => {
    if (req.t === "a") {
      dropSession(port.s.tabId_)
      return { ok: 1 }
    }
    if (req.t === "v") { return await handleViewport(port) }
    if (req.t === "t") { return await handleTile(req, port) }
    if (req.t === "f") { return await handleFinish(port) }
    return { ok: 0, e: "Unknown screenshot request" }
  }
  void run().then(
      res => { sendResponse(port, msgId, res) },
      err => {
        dropSession(port.s.tabId_)
        sendResponse(port, msgId, { ok: 0, e: errMsg(err) })
      })
  return port
}
