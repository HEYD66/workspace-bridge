// read_image 可选缩图/压缩：Windows 下用自带的 PowerShell + System.Drawing，不引入原生图像依赖
import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { IMAGE_MIME, sniffImage, type ImageFormat, type ImageMeta } from './imageInfo'

const execFileAsync = promisify(execFile)

/** System.Drawing 原生支持的输入格式（WebP / SVG / ICO 不走这条路） */
const TRANSFORMABLE: ReadonlySet<ImageFormat> = new Set(['png', 'jpeg', 'gif', 'bmp'])

export type OutputImageFormat = 'original' | 'jpeg' | 'png'

export interface ImageTransformOptions {
  maxWidth?: number
  outputFormat?: OutputImageFormat
  quality?: number
}

export interface ImageTransformResult {
  data: Buffer
  format: 'jpeg' | 'png'
  mime: string
  width: number | null
  height: number | null
}

const PS_SCRIPT = `
Add-Type -AssemblyName System.Drawing
$inPath = $env:WB_IMG_IN
$outPath = $env:WB_IMG_OUT
$maxW = [int]$env:WB_IMG_MAX_W
$fmt = $env:WB_IMG_FMT
$quality = [long]$env:WB_IMG_Q
$src = [System.Drawing.Image]::FromFile($inPath)
try {
  $w = $src.Width
  $h = $src.Height
  if ($maxW -gt 0 -and $w -gt $maxW) {
    $nw = $maxW
    $nh = [Math]::Max(1, [int][Math]::Round($h * ($maxW / [double]$w)))
  } else {
    $nw = $w
    $nh = $h
  }
  $pxFmt = if ($fmt -eq 'jpeg') { [System.Drawing.Imaging.PixelFormat]::Format24bppRgb } else { [System.Drawing.Imaging.PixelFormat]::Format32bppArgb }
  $dst = New-Object System.Drawing.Bitmap($nw, $nh, $pxFmt)
  try {
    $g = [System.Drawing.Graphics]::FromImage($dst)
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
      if ($fmt -eq 'jpeg') {
        $g.Clear([System.Drawing.Color]::White)
      }
      $g.DrawImage($src, 0, 0, $nw, $nh)
    } finally {
      $g.Dispose()
    }
    if ($fmt -eq 'jpeg') {
      $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
      $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $quality)
      $dst.Save($outPath, $codec, $ep)
    } else {
      $dst.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    }
  } finally {
    $dst.Dispose()
  }
} finally {
  $src.Dispose()
}
`.trim()

/** 判断本次请求是否需要执行缩放或转码，并确定目标格式 */
export function resolveTransformPlan(
  meta: ImageMeta,
  opts: ImageTransformOptions
): { targetFormat: 'jpeg' | 'png'; maxWidth: number; quality: number } | null {
  const maxWidth = opts.maxWidth && opts.maxWidth > 0 ? Math.floor(opts.maxWidth) : 0
  const requestedFormat = opts.outputFormat ?? 'original'
  const hasQuality = opts.quality !== undefined
  const quality = Math.min(95, Math.max(10, Math.floor(opts.quality ?? 75)))

  const targetFormat: 'jpeg' | 'png' =
    requestedFormat === 'jpeg'
      ? 'jpeg'
      : requestedFormat === 'png'
        ? 'png'
        : hasQuality
          ? 'jpeg'
          : meta.format === 'jpeg'
            ? 'jpeg'
            : 'png'

  const needsResize = maxWidth > 0 && meta.width !== null && meta.width > maxWidth
  const needsReencode = requestedFormat !== 'original' || (targetFormat === 'jpeg' && hasQuality)
  if (!needsResize && !needsReencode) return null

  return { targetFormat, maxWidth, quality }
}

/**
 * 按需缩放或转码图片。
 * - 不需要转换时返回 `{ transformed: null }`
 * - 不支持或失败时返回 `{ transformed: null, note: '...' }`（调用方可安全回退原图）
 */
export async function transformImage(
  buf: Buffer,
  meta: ImageMeta,
  opts: ImageTransformOptions
): Promise<{ transformed: ImageTransformResult | null; note?: string }> {
  const plan = resolveTransformPlan(meta, opts)
  if (!plan) return { transformed: null }

  if (!TRANSFORMABLE.has(meta.format)) {
    return { transformed: null, note: `${meta.format.toUpperCase()} 不支持内置缩放/转码，已返回原图` }
  }
  if (process.platform !== 'win32') {
    return { transformed: null, note: '当前平台不支持内置图片缩放/转码，已返回原图' }
  }

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wb-img-'))
  const inPath = path.join(dir, `in.${meta.format}`)
  const outPath = path.join(dir, `out.${plan.targetFormat}`)
  try {
    await fsp.writeFile(inPath, buf)
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
      {
        timeout: 15_000,
        windowsHide: true,
        env: {
          ...process.env,
          WB_IMG_IN: inPath,
          WB_IMG_OUT: outPath,
          WB_IMG_MAX_W: String(plan.maxWidth),
          WB_IMG_FMT: plan.targetFormat,
          WB_IMG_Q: String(plan.quality)
        }
      }
    )
    const outBuf = await fsp.readFile(outPath)
    const outMeta = sniffImage(outBuf)
    return {
      transformed: {
        data: outBuf,
        format: plan.targetFormat,
        mime: IMAGE_MIME[plan.targetFormat],
        width: outMeta?.width ?? null,
        height: outMeta?.height ?? null
      }
    }
  } catch (err) {
    return { transformed: null, note: `图片缩放/转码失败，已返回原图（${(err as Error).message}）` }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
