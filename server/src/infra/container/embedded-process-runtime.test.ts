import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { EmbeddedProcessRuntime } from './embedded-process-runtime'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-embedded-rt-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('EmbeddedProcessRuntime', () => {
  it('starts child process, streams logs, writes stdin and shuts down gracefully on c_shutdown(true)', async () => {
    const root = makeTempDir()
    const script = path.join(root, 'mock-dst.mjs')
    fs.writeFileSync(script, [
      'process.stdin.setEncoding("utf8");',
      'console.log("Shard server started on port 10999");',
      'process.stdin.on("data", (chunk) => {',
      '  if (chunk.includes("c_shutdown(true)")) {',
      '    console.log("Graceful save complete");',
      '    process.exit(0);',
      '  }',
      '  console.log("CMD:" + chunk.trim());',
      '});',
      'setInterval(() => {}, 1000);',
    ].join('\n'))

    const runtime = new EmbeddedProcessRuntime({ runtimeDir: root })
    const ref = await runtime.createShardContainer({
      instanceId: 'inst-1',
      shard: 'master',
      image: '',
      name: 'bsp-inst-1-master',
      hostInstallPath: root,
      cmd: [process.execPath, script],
      workingDir: root,
    })

    await runtime.start(ref)
    const inspected = await runtime.inspect(ref)
    assert.equal(inspected.running, true)
    assert.ok(inspected.pid && inspected.pid > 0)

    const controller = new AbortController()
    const collected: string[] = []
    const followTask = (async () => {
      for await (const line of runtime.logs(ref, { follow: true, tail: 50, signal: controller.signal })) {
        collected.push(line.text)
        if (line.text.includes('Graceful save complete')) {
          controller.abort()
        }
      }
    })()

    // 等首行就绪
    await new Promise(resolve => setTimeout(resolve, 150))
    const stdinRes = await runtime.execStdin(ref, 'c_announce("hello")')
    assert.equal(stdinRes.exitCode, 0)

    await runtime.stop(ref, 15)
    await followTask

    const afterStop = await runtime.inspect(ref)
    assert.equal(afterStop.running, false)
    assert.equal(afterStop.exitCode, 0)
    assert.ok(collected.some(line => line.includes('CMD:c_announce("hello")')))
    assert.ok(collected.some(line => line.includes('Graceful save complete')))
  })

  it('escalates to SIGKILL on process group when process ignores c_shutdown and SIGTERM', async () => {
    const root = makeTempDir()
    const script = path.join(root, 'stubborn.mjs')
    fs.writeFileSync(script, [
      'process.on("SIGTERM", () => {});',
      'console.log("stubborn ready");',
      'setInterval(() => {}, 1000);',
    ].join('\n'))

    const runtime = new EmbeddedProcessRuntime({ runtimeDir: root })
    const ref = await runtime.createShardContainer({
      instanceId: 'inst-2',
      shard: 'master',
      image: '',
      name: 'bsp-inst-2-master',
      hostInstallPath: root,
      cmd: [process.execPath, script],
      workingDir: root,
    })

    await runtime.start(ref)
    await new Promise(resolve => setTimeout(resolve, 120))
    await runtime.emergencyRemove(ref)
    assert.equal(await runtime.findByName('bsp-inst-2-master'), undefined)
  })

  it('shutdownAll concurrently sends c_shutdown(true) to all active shards', async () => {
    const root = makeTempDir()
    const script = path.join(root, 'graceful.mjs')
    fs.writeFileSync(script, [
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (d) => { if (d.includes("c_shutdown(true)")) process.exit(0); });',
      'setInterval(() => {}, 1000);',
    ].join('\n'))

    const runtime = new EmbeddedProcessRuntime({ runtimeDir: root })
    const master = await runtime.createShardContainer({
      instanceId: 'inst-3',
      shard: 'master',
      image: '',
      name: 'bsp-inst-3-master',
      hostInstallPath: root,
      cmd: [process.execPath, script],
      workingDir: root,
    })
    const caves = await runtime.createShardContainer({
      instanceId: 'inst-3',
      shard: 'caves',
      image: '',
      name: 'bsp-inst-3-caves',
      hostInstallPath: root,
      cmd: [process.execPath, script],
      workingDir: root,
    })

    await runtime.start(master)
    await runtime.start(caves)
    await runtime.shutdownAll(10_000)

    assert.equal((await runtime.inspect(master)).running, false)
    assert.equal((await runtime.inspect(caves)).running, false)
  })

  it('emits running state changes and reports desktop host resources', async () => {
    const root = makeTempDir()
    const script = path.join(root, 'notify.mjs')
    fs.writeFileSync(script, [
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (d) => { if (d.includes("c_shutdown(true)")) process.exit(0); });',
      'setInterval(() => {}, 1000);',
    ].join('\n'))

    const events: number[] = []
    const runtime = new EmbeddedProcessRuntime({
      runtimeDir: root,
      deploymentKind: 'desktop',
      onRunningStateChanged: list => events.push(list.length),
    })

    const ref = await runtime.createShardContainer({
      instanceId: 'inst-desktop',
      shard: 'master',
      image: '',
      name: 'bsp-inst-desktop-master',
      hostInstallPath: root,
      cmd: [process.execPath, script],
      workingDir: root,
    })
    await runtime.start(ref)
    assert.deepEqual(runtime.listRunningInstances(), [{
      instanceId: 'inst-desktop',
      shards: ['master'],
      runningShardCount: 1,
    }])

    const host = await runtime.hostResources()
    assert.equal(host.source, 'desktop-host')
    assert.ok((host.totalMb ?? 0) > 0)
    assert.ok((host.availableMb ?? 0) > 0)

    await runtime.stop(ref, 10)
    assert.deepEqual(runtime.listRunningInstances(), [])
    assert.deepEqual(events, [1, 0])
  })
})
