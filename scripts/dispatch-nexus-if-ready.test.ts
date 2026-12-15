import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  dispatchNexusIfReady,
  findMissingReleaseAssets,
  getRequiredReleaseAssets
} from './dispatch-nexus-if-ready.mjs'

const SAMPLE_TAG = 'v1.3.0'
const SAMPLE_SHA = 'a'.repeat(40)

function createMockFetch(routes) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body })
    for (const handler of routes) {
      const result = handler(url, init)
      if (result) {
        return {
          ok: result.status >= 200 && result.status < 300,
          status: result.status,
          json: async () => result.body,
          text: async () => typeof result.body === 'string' ? result.body : JSON.stringify(result.body ?? '')
        }
      }
    }
    throw new Error(`Unexpected fetch URL: ${url}`)
  }
  return { calls, fetchImpl }
}

test('non-formal tags are skipped without calling GitHub API', async () => {
  const { calls, fetchImpl } = createMockFetch([])
  const result = await dispatchNexusIfReady({
    tag: 'v1.3.0-rc.1',
    sha: SAMPLE_SHA,
    dispatchToken: 'token',
    fetchImpl,
    log: () => {}
  })
  assert.deepEqual(result, { dispatched: false, reason: 'non-formal-tag' })
  assert.equal(calls.length, 0)
})

test('404 release exits cleanly while waiting for the peer workflow', async () => {
  const { calls, fetchImpl } = createMockFetch([
    url => (url.includes('/releases/tags/') ? { status: 404, body: { message: 'Not Found' } } : null)
  ])
  const result = await dispatchNexusIfReady({
    tag: SAMPLE_TAG,
    sha: SAMPLE_SHA,
    dispatchToken: 'token',
    fetchImpl,
    log: () => {}
  })
  assert.deepEqual(result, { dispatched: false, reason: 'release-not-found' })
  assert.equal(calls.length, 1)
})

test('missing Windows or Linux assets skip dispatch without error', async () => {
  const allAssets = getRequiredReleaseAssets(SAMPLE_TAG)
  assert.equal(allAssets.length, 6)
  assert.deepEqual(findMissingReleaseAssets(SAMPLE_TAG, allAssets.slice(0, 3)), allAssets.slice(3))

  const { calls, fetchImpl } = createMockFetch([
    url => (url.includes('/releases/tags/')
      ? {
          status: 200,
          body: {
            draft: false,
            prerelease: false,
            assets: allAssets.slice(0, 3).map(name => ({ name }))
          }
        }
      : null)
  ])
  const result = await dispatchNexusIfReady({
    tag: SAMPLE_TAG,
    sha: SAMPLE_SHA,
    dispatchToken: 'token',
    fetchImpl,
    log: () => {}
  })
  assert.equal(result.dispatched, false)
  assert.equal(result.reason, 'missing-assets')
  assert.equal(result.missing?.length, 3)
  assert.equal(calls.length, 1)
})

test('complete 6-asset release dispatches panel-release to Nexus', async () => {
  const allAssets = getRequiredReleaseAssets(SAMPLE_TAG)
  const { calls, fetchImpl } = createMockFetch([
    url => (url.includes('/releases/tags/')
      ? {
          status: 200,
          body: {
            draft: false,
            prerelease: false,
            assets: allAssets.map(name => ({ name }))
          }
        }
      : null),
    url => (url.endsWith('/dispatches') ? { status: 204, body: '' } : null)
  ])
  const result = await dispatchNexusIfReady({
    tag: SAMPLE_TAG,
    sha: SAMPLE_SHA,
    dispatchToken: 'dispatch-secret',
    fetchImpl,
    log: () => {}
  })
  assert.deepEqual(result, { dispatched: true, tag: SAMPLE_TAG, sha: SAMPLE_SHA })
  assert.equal(calls.length, 2)
  assert.equal(calls[1]?.method, 'POST')
  assert.deepEqual(JSON.parse(String(calls[1]?.body)), {
    event_type: 'panel-release',
    client_payload: { tag: SAMPLE_TAG, sha: SAMPLE_SHA }
  })
})

test('complete release fails loudly if NEXUS_DISPATCH_TOKEN is missing', async () => {
  const allAssets = getRequiredReleaseAssets(SAMPLE_TAG)
  const { fetchImpl } = createMockFetch([
    url => (url.includes('/releases/tags/')
      ? {
          status: 200,
          body: {
            draft: false,
            prerelease: false,
            assets: allAssets.map(name => ({ name }))
          }
        }
      : null)
  ])
  await assert.rejects(
    dispatchNexusIfReady({
      tag: SAMPLE_TAG,
      sha: SAMPLE_SHA,
      dispatchToken: '',
      githubToken: 'read-token',
      fetchImpl,
      log: () => {}
    }),
    /NEXUS_DISPATCH_TOKEN/
  )
})
