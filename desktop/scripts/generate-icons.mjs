import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(desktopDir, '..')
const buildDir = path.join(desktopDir, 'build')
const resourcesDir = path.join(desktopDir, 'resources')

const desktopLogoPng = path.join(buildDir, 'logo.png')
const logoPng = path.join(repoRoot, 'src', 'assets', 'images', 'logo.png')
const faviconPng = path.join(repoRoot, 'public', 'favicon.png')

function buildMultiFrameIco(frames) {
  const headerSize = 6
  const dirEntrySize = 16
  let offset = headerSize + dirEntrySize * frames.length

  const header = Buffer.alloc(headerSize)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(frames.length, 4)

  const entries = []
  for (const frame of frames) {
    const entry = Buffer.alloc(dirEntrySize)
    const dim = frame.size >= 256 ? 0 : frame.size
    entry.writeUInt8(dim, 0)
    entry.writeUInt8(dim, 1)
    entry.writeUInt8(0, 2)
    entry.writeUInt8(0, 3)
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(frame.data.length, 8)
    entry.writeUInt32LE(offset, 12)
    entries.push(entry)
    offset += frame.data.length
  }

  return Buffer.concat([header, ...entries, ...frames.map(f => f.data)])
}

function resizePngWithDotNet(sourcePath, sizes, tempDir) {
  const srcEscaped = sourcePath.replace(/'/g, "''")
  const outEscaped = tempDir.replace(/'/g, "''")
  const sizeList = sizes.join(',')
  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile('${srcEscaped}')
try {
  foreach ($s in @(${sizeList})) {
    $bmp = New-Object System.Drawing.Bitmap($s, $s)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $g.Clear([System.Drawing.Color]::Transparent)
      $g.DrawImage($src, 0, 0, $s, $s)
    } finally {
      $g.Dispose()
    }
    $outFile = Join-Path '${outEscaped}' ("icon_" + $s + ".png")
    $bmp.Save($outFile, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
  }
} finally {
  $src.Dispose()
}
`
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    stdio: 'pipe',
  })

  return sizes.map(size => ({
    size,
    data: fs.readFileSync(path.join(tempDir, `icon_${size}.png`)),
  }))
}

function main() {
  fs.mkdirSync(buildDir, { recursive: true })
  fs.mkdirSync(resourcesDir, { recursive: true })

  // 桌面端 Logo 与 Web 面板 Logo 相互独立：存在 desktop/build/logo.png 时只改 Windows 客户端图标
  const sourceImage = [desktopLogoPng, logoPng, faviconPng].find(p => fs.existsSync(p))
  if (!sourceImage) {
    throw new Error(`未找到图标源文件: ${desktopLogoPng}、${logoPng} 或 ${faviconPng}`)
  }

  const icoPath = path.join(buildDir, 'icon.ico')
  const trayPath = path.join(resourcesDir, 'tray.png')

  if (process.platform === 'win32') {
    const tempDir = fs.mkdtempSync(path.join(desktopDir, '.icon-tmp-'))
    try {
      const frames = resizePngWithDotNet(sourceImage, [16, 32, 48, 128, 256], tempDir)
      fs.writeFileSync(icoPath, buildMultiFrameIco(frames))
      const trayFrame = frames.find(f => f.size === 32) ?? frames[frames.length - 1]
      fs.writeFileSync(trayPath, trayFrame.data)
    }
    finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  }
  else {
    const fallbackData = fs.readFileSync(faviconPng)
    const size = fallbackData.readUInt32BE(16)
    fs.writeFileSync(icoPath, buildMultiFrameIco([{ size, data: fallbackData }]))
    fs.writeFileSync(trayPath, fallbackData)
  }

  console.log(`[desktop/icons] 已生成 ${icoPath} 与 ${trayPath}`)
}

main()
