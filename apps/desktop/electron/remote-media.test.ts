import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { onTestFinished, test } from 'vitest'

import {
  parseRemoteMediaTarget,
  proxyRemoteMedia,
  saveRemoteMediaToDirectory,
  saveRemoteMediaToFile,
  serveRemoteMediaRequest
} from './remote-media'

test('saveRemoteMediaToFile streams the authenticated response to a new file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-remote-media-'))
  const destination = path.join(dir, 'demo.mp4')

  onTestFinished(() => rm(dir, { recursive: true, force: true }))

  const result = await saveRemoteMediaToFile(
    'hermes-media://stream/%2Fsrv%2Fdemo.mp4?gateway=https%3A%2F%2Fgw.example',
    destination,
    {
      oauthFetch: async (_url, init) => {
        assert.ok(init?.signal)

        return new Response(new Uint8Array([0, 1, 2, 3]))
      },
      resolveConnection: async () => ({ authMode: 'oauth', baseUrl: 'https://gw.example', mode: 'remote' }),
      tokenFetch: async () => assert.fail('token fetch must not run')
    }
  )

  assert.equal(result, true)
  assert.deepEqual(await readFile(destination), Buffer.from([0, 1, 2, 3]))
  assert.deepEqual(await readdir(dir), ['demo.mp4'])
})

test('saveRemoteMediaToFile removes a failed new file and never overwrites an existing file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-remote-media-'))
  const failedDestination = path.join(dir, 'failed.mp4')
  const existingDestination = path.join(dir, 'existing.mp4')

  const failingBody = new ReadableStream({
    start(controller) {
      controller.error(new Error('upstream failed'))
    }
  })

  const runtime = {
    oauthFetch: async () => new Response(failingBody),
    resolveConnection: async () => ({ authMode: 'oauth' as const, baseUrl: 'https://gw.example', mode: 'remote' as const }),
    tokenFetch: async () => assert.fail('token fetch must not run')
  }

  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await writeFile(existingDestination, 'keep me')

  await assert.rejects(
    saveRemoteMediaToFile(
      'hermes-media://stream/%2Fsrv%2Fdemo.mp4?gateway=https%3A%2F%2Fgw.example',
      failedDestination,
      runtime
    ),
    /upstream failed/
  )
  await assert.rejects(
    saveRemoteMediaToFile(
      'hermes-media://stream/%2Fsrv%2Fdemo.mp4?gateway=https%3A%2F%2Fgw.example',
      existingDestination,
      {
        ...runtime,
        oauthFetch: async () => new Response('replacement')
      }
    ),
    error => (error as NodeJS.ErrnoException).code === 'EEXIST'
  )

  assert.equal(await readFile(existingDestination, 'utf8'), 'keep me')
  assert.deepEqual(await readdir(dir), ['existing.mp4'])
})

test('saveRemoteMediaToFile never removes a replacement installed after its reservation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-remote-media-'))
  const destination = path.join(dir, 'demo.mp4')

  const failingBody = new ReadableStream({
    start(controller) {
      controller.error(new Error('upstream failed'))
    }
  })

  onTestFinished(() => rm(dir, { recursive: true, force: true }))

  await assert.rejects(
    saveRemoteMediaToFile(
      'hermes-media://stream/%2Fsrv%2Fdemo.mp4?gateway=https%3A%2F%2Fgw.example',
      destination,
      {
        oauthFetch: async () => {
          await rm(destination, { force: true })
          await writeFile(destination, 'replacement')

          return new Response(failingBody)
        },
        resolveConnection: async () => ({ authMode: 'oauth', baseUrl: 'https://gw.example', mode: 'remote' }),
        tokenFetch: async () => assert.fail('token fetch must not run')
      }
    ),
    /upstream failed/
  )

  assert.equal(await readFile(destination, 'utf8'), 'replacement')
  assert.deepEqual(await readdir(dir), ['demo.mp4'])
})

test('saveRemoteMediaToFile refuses success when its destination is replaced during transfer', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-remote-media-'))
  const destination = path.join(dir, 'demo.mp4')

  onTestFinished(() => rm(dir, { recursive: true, force: true }))

  await assert.rejects(
    saveRemoteMediaToFile(
      'hermes-media://stream/%2Fsrv%2Fdemo.mp4?gateway=https%3A%2F%2Fgw.example',
      destination,
      {
        oauthFetch: async () => {
          await rm(destination, { force: true })
          await writeFile(destination, 'replacement')

          return new Response('downloaded media')
        },
        resolveConnection: async () => ({ authMode: 'oauth', baseUrl: 'https://gw.example', mode: 'remote' }),
        tokenFetch: async () => assert.fail('token fetch must not run')
      }
    ),
    (error: NodeJS.ErrnoException) => error.code === 'EEXIST'
  )

  assert.equal(await readFile(destination, 'utf8'), 'replacement')
  assert.deepEqual(await readdir(dir), ['demo.mp4'])
})

test('saveRemoteMediaToDirectory preserves existing files and separates concurrent downloads', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-remote-media-'))
  const rawUrl = 'hermes-media://stream/%2Fsrv%2Fdemo.mp4?gateway=https%3A%2F%2Fgw.example'
  let fetches = 0

  const runtime = {
    oauthFetch: async () => {
      fetches += 1

      return new Response('new media')
    },
    resolveConnection: async () => ({ authMode: 'oauth' as const, baseUrl: 'https://gw.example', mode: 'remote' as const }),
    tokenFetch: async () => assert.fail('token fetch must not run')
  }

  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'demo.mp4'), 'existing')

  const [first, second] = await Promise.all([
    saveRemoteMediaToDirectory(rawUrl, dir, runtime),
    saveRemoteMediaToDirectory(rawUrl, dir, runtime)
  ])

  assert.deepEqual(new Set([path.basename(first), path.basename(second)]), new Set(['demo (1).mp4', 'demo (2).mp4']))
  assert.equal(await readFile(path.join(dir, 'demo.mp4'), 'utf8'), 'existing')
  assert.equal(await readFile(first, 'utf8'), 'new media')
  assert.equal(await readFile(second, 'utf8'), 'new media')
  assert.equal(fetches, 2)
})

test('saveRemoteMediaToDirectory sanitizes unsafe Windows filenames before reserving the destination', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-remote-media-'))

  const cases = [
    ['victim.txt:payload.mp4', 'victim.txt_payload.mp4'],
    ['CON.mp4', '_CON.mp4'],
    ['COM¹.txt', '_COM¹.txt'],
    ['LPT³.log', '_LPT³.log'],
    ['bad<name>.mp4', 'bad_name_.mp4']
  ] as const

  const runtime = {
    oauthFetch: async () => new Response('safe media'),
    resolveConnection: async () => ({
      authMode: 'oauth' as const,
      baseUrl: 'https://gw.example',
      mode: 'remote' as const,
      source: 'config'
    }),
    tokenFetch: async () => assert.fail('token fetch must not run')
  }

  onTestFinished(() => rm(dir, { recursive: true, force: true }))

  for (const [remoteName, expectedLocalName] of cases) {
    const rawUrl = `hermes-media://stream/${encodeURIComponent(`/srv/${remoteName}`)}?gateway=https%3A%2F%2Fgw.example`
    const destination = await saveRemoteMediaToDirectory(rawUrl, dir, runtime)

    assert.equal(path.basename(destination), expectedLocalName)
    assert.equal(await readFile(destination, 'utf8'), 'safe media')
  }
})

test('serveRemoteMediaRequest resolves the scoped connection and returns the upstream 206 response', async () => {
  const profiles: Array<string | undefined> = []

  const upstream = new Response('seek bytes', {
    status: 206,
    headers: { 'Accept-Ranges': 'bytes', 'Content-Range': 'bytes 0-9/100' }
  })

  const response = await serveRemoteMediaRequest(
    {
      headers: new Headers({ Range: 'bytes=0-9' }),
      url: 'hermes-media://stream/%2Fsrv%2Fdemo.mp4?gateway=https%3A%2F%2Fgw.example&profile=garuda'
    },
    {
      oauthFetch: async () => upstream,
      resolveConnection: async profile => {
        profiles.push(profile)

        return { authMode: 'oauth', baseUrl: 'https://gw.example', mode: 'remote', token: null }
      },
      tokenFetch: async () => {
        throw new Error('token fetch must not run')
      }
    }
  )

  assert.deepEqual(profiles, ['garuda'])
  assert.strictEqual(response, upstream)
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('content-range'), 'bytes 0-9/100')
})

test('parseRemoteMediaTarget decodes the scoped gateway, profile, and absolute file path', () => {
  assert.deepEqual(
    parseRemoteMediaTarget(
      'hermes-media://stream/%2Fopt%2Fdata%2Fdownloads%2Fdemo%20video.mp4?gateway=https%3A%2F%2Fgateway.example%2Fhermes&profile=remote-video'
    ),
    {
      filePath: '/opt/data/downloads/demo video.mp4',
      gatewayBaseUrl: 'https://gateway.example/hermes',
      profile: 'remote-video'
    }
  )
})

test('parseRemoteMediaTarget rejects relative gateway paths', () => {
  assert.throws(
    () => parseRemoteMediaTarget('hermes-media://stream/reports%2Fdemo.mp4?gateway=https%3A%2F%2Fgateway.example'),
    /absolute/
  )
})

test('proxyRemoteMedia authenticates token media in a header without exposing it in the URL', async () => {
  const upstream = new Response('token bytes', { status: 200 })
  const calls: Array<{ init?: RequestInit; url: string }> = []

  const response = await proxyRemoteMedia(
    {
      filePath: '/srv/media/demo.mp3',
      gatewayBaseUrl: 'http://gateway.internal:9119'
    },
    {
      authMode: 'token',
      baseUrl: 'http://gateway.internal:9119',
      mode: 'remote',
      token: 'renderer-must-not-see-this'
    },
    new Headers({ Range: 'bytes=0-4095' }),
    {
      oauthFetch: async () => {
        throw new Error('OAuth fetch must not run')
      },
      tokenFetch: async (url, init) => {
        calls.push({ init, url })

        return upstream
      }
    }
  )

  assert.strictEqual(response, upstream)
  assert.equal(calls[0]?.url, 'http://gateway.internal:9119/api/files/download?path=%2Fsrv%2Fmedia%2Fdemo.mp3')
  assert.equal(calls[0]?.url.includes('renderer-must-not-see-this'), false)
  assert.equal(new Headers(calls[0]?.init?.headers).get('x-hermes-session-token'), 'renderer-must-not-see-this')
  assert.equal(new Headers(calls[0]?.init?.headers).get('range'), 'bytes=0-4095')
  assert.equal(calls[0]?.init?.redirect, 'error')
})

test('proxyRemoteMedia streams OAuth media with Range through the authenticated session', async () => {
  const upstream = new Response('partial bytes', {
    status: 206,
    headers: {
      'Accept-Ranges': 'bytes',
      'Content-Range': 'bytes 1024-2047/27727366',
      'Content-Type': 'video/mp4'
    }
  })

  const calls: Array<{ init?: RequestInit; url: string }> = []

  const response = await proxyRemoteMedia(
    {
      filePath: '/opt/data/downloads/demo video.mp4',
      gatewayBaseUrl: 'https://gateway.example/hermes/',
      profile: 'remote-video'
    },
    {
      authMode: 'oauth',
      baseUrl: 'https://gateway.example/hermes',
      mode: 'remote',
      source: 'config',
      token: null
    },
    new Headers({
      'If-Range': '"etag-123"',
      Range: 'bytes=1024-2047',
      'X-Untrusted-Renderer-Header': 'must-not-forward'
    }),
    {
      oauthFetch: async (url, init) => {
        calls.push({ init, url })

        return upstream
      },
      tokenFetch: async () => {
        throw new Error('token fetch must not run')
      }
    }
  )

  assert.strictEqual(response, upstream)
  assert.equal(calls.length, 1)
  assert.equal(
    calls[0]?.url,
    'https://gateway.example/hermes/api/files/download?path=%2Fopt%2Fdata%2Fdownloads%2Fdemo%20video.mp4&profile=remote-video'
  )
  assert.equal(new Headers(calls[0]?.init?.headers).get('range'), 'bytes=1024-2047')
  assert.equal(new Headers(calls[0]?.init?.headers).get('if-range'), '"etag-123"')
  assert.equal(new Headers(calls[0]?.init?.headers).has('x-untrusted-renderer-header'), false)
  assert.equal(calls[0]?.init?.credentials, 'include')
  assert.equal(calls[0]?.init?.redirect, 'error')
})

test('proxyRemoteMedia keeps profile scope in the backend for a per-profile remote override', async () => {
  const calls: string[] = []

  await proxyRemoteMedia(
    {
      filePath: '/srv/media/demo.mp4',
      gatewayBaseUrl: 'https://profile-gateway.example',
      profile: 'remote-video'
    },
    {
      authMode: 'oauth',
      baseUrl: 'https://profile-gateway.example',
      mode: 'remote',
      source: 'profile'
    },
    new Headers(),
    {
      oauthFetch: async url => {
        calls.push(url)

        return new Response('media')
      },
      tokenFetch: async () => assert.fail('token fetch must not run')
    }
  )

  assert.deepEqual(calls, ['https://profile-gateway.example/api/files/download?path=%2Fsrv%2Fmedia%2Fdemo.mp4'])
})
