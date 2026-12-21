/**
 * grounder.js —— 零依赖精准视觉定位几何层（纯 DS 开箱即用）
 *
 * 默认通道（纯 DSH，零本地模型、零 GPU 依赖）：分辨率自适应两级渐进 Crop-Zoom
 *   - 按显示器物理分辨率自动计算 Stage-2（28% 屏宽，4K/5K 下原生缩放到 768px 保持清晰度与速度）
 *     与 Stage-3（14% 屏宽，2× 原生放大至 512×512 锁定极小图标/滑块/按钮），全程零应用特异化
 *   - 纯几何逆投影回全屏 0..1000 坐标，带防飘移跳变限幅
 *
 * 兼容通道（可选外部 OpenAI-compatible 定位端点）：保留 `groundWithExternalModel` 供高级自定义使用
 */

import { parseCommandLine } from './protocol.js'

const clampNorm = (v) => {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(1000, n))
}

/**
 * 按显示器物理分辨率自适应计算两级渐进裁剪尺寸（兼容 720p / 1080p / 2.5K / 4K / 5K / 6K）
 */
export function computeAdaptiveCropSizes(monitorW, monitorH, overrideMidPx = 0) {
  const w = Math.max(1, Math.round(Number(monitorW) || 1920))
  const h = Math.max(1, Math.round(Number(monitorH) || 1080))
  const maxDim = Math.max(w, h)
  const midCropPx = overrideMidPx > 0
    ? Math.max(256, Math.min(1440, Math.round(overrideMidPx)))
    : Math.max(512, Math.min(1280, Math.round(0.28 * maxDim)))
  const midResizeTo = midCropPx > 768 ? 768 : 0
  const tightCropPx = Math.max(256, Math.min(512, Math.round(0.14 * maxDim)))
  const tightResizeTo = tightCropPx < 512 ? 512 : 0
  return { midCropPx, midResizeTo, tightCropPx, tightResizeTo }
}

/**
 * 计算以粗坐标为中心的 1:1 原生正方形裁剪框（严格限幅在屏幕内）
 */
export function computeSquareCropRect(centerNormX, centerNormY, monitorW, monitorH, cropPx = 512) {
  const w = Math.max(1, Math.round(Number(monitorW) || 1920))
  const h = Math.max(1, Math.round(Number(monitorH) || 1080))
  const sz = Math.max(160, Math.min(1440, Math.round(Number(cropPx) || 512)))
  const cw = Math.min(sz, w)
  const ch = Math.min(sz, h)
  const cx = (Math.max(0, Math.min(1000, Number(centerNormX) || 500)) / 1000) * Math.max(1, w - 1)
  const cy = (Math.max(0, Math.min(1000, Number(centerNormY) || 500)) / 1000) * Math.max(1, h - 1)
  const left = Math.max(0, Math.min(w - cw, Math.round(cx - cw / 2)))
  const top = Math.max(0, Math.min(h - ch, Math.round(cy - ch / 2)))
  return { left, top, width: cw, height: ch }
}

/**
 * 将局部裁剪图内的 0..1000 归一化坐标精确映射回全屏 0..1000 坐标
 */
export function mapCropNormToScreenNorm(cropNormX, cropNormY, cropRect, monitorW, monitorH) {
  const cx = Math.max(0, Math.min(1000, Number(cropNormX)))
  const cy = Math.max(0, Math.min(1000, Number(cropNormY)))
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null
  const w = Math.max(1, Number(monitorW) || 1920)
  const h = Math.max(1, Number(monitorH) || 1080)
  const px = cropRect.left + (cx / 1000) * Math.max(1, cropRect.width - 1)
  const py = cropRect.top + (cy / 1000) * Math.max(1, cropRect.height - 1)
  return {
    x: clampNorm((px / Math.max(1, w - 1)) * 1000),
    y: clampNorm((py / Math.max(1, h - 1)) * 1000),
  }
}

/**
 * 通用解析多种 GUI Grounding 输出格式，统一归一化到 0..1000
 */
export function parseGroundingPoint(rawText, { imgW = 1000, imgH = 1000, coordMode = 'auto' } = {}) {
  const s = String(rawText || '').trim()
  if (!s) return null

  const toNorm = (rx, ry) => {
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || rx < 0 || ry < 0) return null
    if (coordMode === 'pixel' || (coordMode === 'auto' && (rx > 1000 || ry > 1000))) {
      return {
        x: clampNorm((rx / Math.max(1, imgW - 1)) * 1000),
        y: clampNorm((ry / Math.max(1, imgH - 1)) * 1000),
      }
    }
    if (coordMode === 'unit' || (coordMode === 'auto' && rx >= 0 && rx <= 1 && ry >= 0 && ry <= 1 && (String(rx).includes('.') || String(ry).includes('.')))) {
      return {
        x: clampNorm(rx * 1000),
        y: clampNorm(ry * 1000),
      }
    }
    return { x: clampNorm(rx), y: clampNorm(ry) }
  }

  for (const line of s.split(/\r?\n/)) {
    const act = parseCommandLine(line)
    if (act && typeof act.x === 'number' && typeof act.y === 'number') {
      return { x: act.x, y: act.y }
    }
  }

  const jsonStart = s.indexOf('{')
  const jsonEnd = s.lastIndexOf('}')
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const obj = JSON.parse(s.slice(jsonStart, jsonEnd + 1))
      if (typeof obj.x === 'number' && typeof obj.y === 'number') return toNorm(obj.x, obj.y)
      if (Array.isArray(obj.point) && obj.point.length >= 2) return toNorm(Number(obj.point[0]), Number(obj.point[1]))
      if (Array.isArray(obj.coordinate) && obj.coordinate.length >= 2) return toNorm(Number(obj.coordinate[0]), Number(obj.coordinate[1]))
      if (Array.isArray(obj.bbox_2d) && obj.bbox_2d.length >= 4) {
        return toNorm((Number(obj.bbox_2d[0]) + Number(obj.bbox_2d[2])) / 2, (Number(obj.bbox_2d[1]) + Number(obj.bbox_2d[3])) / 2)
      }
    } catch { /* fallback to regex */ }
  }

  const tagMatch = s.match(/<point>\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*<\/point>/i)
  if (tagMatch) return toNorm(Number(tagMatch[1]), Number(tagMatch[2]))

  const boxMatch = s.match(/\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]/)
  if (boxMatch) {
    return toNorm((Number(boxMatch[1]) + Number(boxMatch[3])) / 2, (Number(boxMatch[2]) + Number(boxMatch[4])) / 2)
  }

  const pairMatch = s.match(/(?:point|click|tap|start_box|coordinate)?\s*[\(\[]\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*[\)\]]/i)
  if (pairMatch) return toNorm(Number(pairMatch[1]), Number(pairMatch[2]))

  return null
}

/**
 * 可选外部 OpenAI-compatible 定位端点适配器（默认关闭，保留兼容）
 */
export async function groundWithExternalModel({
  baseUrl,
  apiKey = '',
  model,
  jpegBase64,
  instruction,
  imgW = 1000,
  imgH = 1000,
  coordMode = 'auto',
  signal,
  fetchImpl = fetch,
}) {
  if (!baseUrl) throw new Error('System-1 Grounder 缺少 grounderBaseUrl')
  const url = baseUrl.replace(/\/+$/, '') + '/chat/completions'
  const coordHint = coordMode === 'pixel'
    ? `pixel integers x in 0..${imgW - 1}, y in 0..${imgH - 1}`
    : 'normalized integers x y in 0..1000 (0,0=top-left, 1000,1000=bottom-right)'

  const body = {
    model: model || 'ui-tars',
    temperature: 0,
    max_tokens: 48,
    stream: false,
    thinking: { type: 'disabled' },
    enable_thinking: false,
    messages: [
      {
        role: 'system',
        content: `You are a precision GUI grounding model. Given a screenshot and a target description, output ONLY the target center coordinate as \`c x y\` using ${coordHint}. No explanation.`,
      },
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpegBase64}` } },
          { type: 'text', text: `Target: ${instruction}` },
        ],
      },
    ],
  }
  const headers = { 'content-type': 'application/json' }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`

  const t0 = performance.now()
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  })
  const ms = +(performance.now() - t0).toFixed(1)
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    return { ok: false, error: `Grounder HTTP ${res.status}: ${errText.slice(0, 180)}`, ms }
  }
  const data = await res.json()
  const rawText = String(data?.choices?.[0]?.message?.content ?? '').trim()
  const pt = parseGroundingPoint(rawText, { imgW, imgH, coordMode })
  if (!pt) {
    return { ok: false, error: 'grounder_unparseable', rawText: rawText.slice(0, 120), ms }
  }
  return { ok: true, x: pt.x, y: pt.y, rawText: rawText.slice(0, 120), ms, provider: 'external-grounder' }
}

export const CROP_ZOOM_SYSTEM_PROMPT = `You are Skydive, a precision GUI grounding engine inspecting a native zoomed square crop.
Coordinates are normalized integers x y in 0..1000 relative to THIS cropped square image (0,0 = top-left of crop, 1000,1000 = bottom-right of crop).
Pay careful attention to exact sub-parts if requested (e.g., slider bar vs nearby +/- button, corner of a cell, specific icon vs neighbor).
Output ONLY one single click command line: \`c x y\` (no prose, no markdown).`
