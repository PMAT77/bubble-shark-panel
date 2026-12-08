import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopDir = path.resolve(__dirname, '..')
const releaseDir = path.join(desktopDir, 'release')
const unpackedDir = path.join(releaseDir, 'win-unpacked')
const pkg = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'))

function main() {
  if (!fs.existsSync(unpackedDir)) {
    throw new Error(`未找到打包产物目录: ${unpackedDir}`)
  }

  const stagingDir = path.join(releaseDir, '.portable-staging')
  const portableZip = path.join(releaseDir, `BubbleSharkPanel-Portable-${pkg.version}-x64.zip`)

  fs.rmSync(stagingDir, { recursive: true, force: true })
  fs.rmSync(portableZip, { force: true })

  try {
    fs.cpSync(unpackedDir, stagingDir, { recursive: true })
    // 仅在便携版压缩包根目录写入 .portable 标记，绝不污染 win-unpacked 或 NSIS 安装包
    fs.writeFileSync(path.join(stagingDir, '.portable'), '1\n', 'utf8')

    const sysTar = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'tar.exe')
      : 'C:\\Windows\\System32\\tar.exe'

    if (process.platform === 'win32' && fs.existsSync(sysTar)) {
      execFileSync(sysTar, ['-a', '-c', '-f', portableZip, '-C', stagingDir, '.'], {
        stdio: 'inherit',
      })
    }
    else {
      const stagingGlob = `${stagingDir.replace(/'/g, "''")}\\*`
      const destZip = portableZip.replace(/'/g, "''")
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path '${stagingGlob}' -DestinationPath '${destZip}' -Force`],
        { stdio: 'inherit' },
      )
    }

    console.log(`[desktop/portable] 已生成便携包: ${portableZip}`)
  }
  finally {
    fs.rmSync(stagingDir, { recursive: true, force: true })
  }
}

main()
