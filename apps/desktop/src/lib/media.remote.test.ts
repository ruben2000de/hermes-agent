// @vitest-environment jsdom
// downloadGatewayMediaFile drives an <a download> click, so these need a DOM.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { $connection } from '@/store/session'

import {
  downloadGatewayMediaFile,
  filePathFromMediaPath,
  gatewayMediaDataUrl,
  isRemoteGateway,
  mediaExternalUrl,
  mediaPlaybackUrl
} from './media'

describe('isRemoteGateway', () => {
  afterEach(() => {
    $connection.set(null)
  })

  it('is false with no connection', () => {
    $connection.set(null)
    expect(isRemoteGateway()).toBe(false)
  })

  it('is false in local mode', () => {
    $connection.set({ mode: 'local' } as never)
    expect(isRemoteGateway()).toBe(false)
  })

  it('is true in remote mode', () => {
    $connection.set({ mode: 'remote' } as never)
    expect(isRemoteGateway()).toBe(true)
  })
})

describe('filePathFromMediaPath', () => {
  it('passes through a plain path', () => {
    expect(filePathFromMediaPath('/home/u/.hermes/images/a.png')).toBe('/home/u/.hermes/images/a.png')
  })

  it('decodes a file:// URL with encoded characters', () => {
    expect(filePathFromMediaPath('file:///tmp/a%20b.png')).toBe('/tmp/a b.png')
  })
})

describe('mediaExternalUrl', () => {
  afterEach(() => {
    $connection.set(null)
  })

  it('passes through http(s) URLs untouched', () => {
    $connection.set({ mode: 'remote', baseUrl: 'https://gw', token: 't' } as never)
    expect(mediaExternalUrl('https://example.com/a.png')).toBe('https://example.com/a.png')
  })

  it('keeps file:// form in local mode', () => {
    $connection.set({ mode: 'local' } as never)
    expect(mediaExternalUrl('/tmp/a.png')).toBe('file:///tmp/a.png')
    expect(mediaExternalUrl('file:///tmp/a.png')).toBe('file:///tmp/a.png')
  })

  it('does not embed a remote session token in an external file URL', () => {
    $connection.set({ mode: 'remote', baseUrl: 'https://gw', token: 's e/cret' } as never)
    const url = mediaExternalUrl('file:///tmp/a b.png')

    expect(url).toBe('file:///tmp/a b.png')
    expect(url).not.toContain('cret')
  })

  it('falls back to file:// when remote connection lacks a token', () => {
    $connection.set({ mode: 'remote', baseUrl: 'https://gw' } as never)
    expect(mediaExternalUrl('/tmp/a.png')).toBe('file:///tmp/a.png')
  })
})

describe('mediaPlaybackUrl', () => {
  afterEach(() => {
    $connection.set(null)
  })

  it('routes OAuth gateway video through the scoped Electron media proxy without credentials', () => {
    $connection.set({
      authMode: 'oauth',
      baseUrl: 'http://192.168.178.57:9119',
      mode: 'remote',
      profile: 'garuda',
      token: ''
    } as never)

    const url = mediaPlaybackUrl('/opt/data/downloads/demo video.mp4')

    expect(url).toBe(
      'hermes-media://stream/%2Fopt%2Fdata%2Fdownloads%2Fdemo%20video.mp4?gateway=http%3A%2F%2F192.168.178.57%3A9119&profile=garuda'
    )
    expect(url).not.toContain('token')
  })

  it('routes token gateway video through the scoped Electron media proxy without credentials', () => {
    $connection.set({ authMode: 'token', mode: 'remote', baseUrl: 'https://gw', token: 's e/cret' } as never)

    const url = mediaPlaybackUrl('/opt/data/downloads/demo video.mp4')

    expect(url).toBe(
      'hermes-media://stream/%2Fopt%2Fdata%2Fdownloads%2Fdemo%20video.mp4?gateway=https%3A%2F%2Fgw'
    )
    expect(url).not.toContain('cret')
  })
})

describe('gatewayMediaDataUrl', () => {
  const api = vi.fn(async ({ path }: { path: string }) => {
    if (path.startsWith('/api/fs/read-data-url?')) {
      return { dataUrl: 'data:image/png;base64,ZHVtbXk=' }
    }

    throw new Error(`unexpected path ${path}`)
  })

  beforeEach(() => {
    api.mockClear()
    vi.stubGlobal('window', { hermesDesktop: { api } })
    $connection.set({ mode: 'remote' } as never)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    $connection.set(null)
  })

  it('reads gateway media through the desktop fs bridge instead of /api/media roots', async () => {
    const url = await gatewayMediaDataUrl('/home/u/.hermes/skills/demo/images/a b.png')

    expect(url).toBe('data:image/png;base64,ZHVtbXk=')
    expect(api).toHaveBeenCalledWith({
      path: '/api/fs/read-data-url?path=%2Fhome%2Fu%2F.hermes%2Fskills%2Fdemo%2Fimages%2Fa%20b.png'
    })
  })
})

describe('downloadGatewayMediaFile', () => {
  const api = vi.fn(async ({ path }: { path: string }) => {
    if (path.startsWith('/api/fs/read-data-url?')) {
      return { dataUrl: 'data:text/markdown;base64,IyByZXBvcnQ=' }
    }

    throw new Error(`unexpected path ${path}`)
  })

  let clickSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    api.mockClear()
    vi.stubGlobal('window', { hermesDesktop: { api }, setTimeout: vi.fn() })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ blob: async () => new Blob(['# report'], { type: 'text/markdown' }) }))
    )
    URL.createObjectURL = vi.fn(() => 'blob:remote-artifact')
    URL.revokeObjectURL = vi.fn()
    clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    $connection.set({ mode: 'remote' } as never)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    clickSpy.mockRestore()
    $connection.set(null)
  })

  it('downloads gateway files through the desktop fs bridge', async () => {
    await downloadGatewayMediaFile('file:///Users/me/project/report.md')

    expect(api).toHaveBeenCalledWith({
      path: '/api/fs/read-data-url?path=%2FUsers%2Fme%2Fproject%2Freport.md'
    })
    expect(clickSpy).toHaveBeenCalledOnce()
  })

  it('streams OAuth gateway files through the scoped native media downloader', async () => {
    const downloadMedia = vi.fn(async (_url: string) => true)
    vi.stubGlobal('window', { hermesDesktop: { api, downloadMedia }, setTimeout: vi.fn() })
    $connection.set({
      authMode: 'oauth',
      mode: 'remote',
      baseUrl: 'https://gw',
      profile: 'garuda',
      token: ''
    } as never)

    await downloadGatewayMediaFile('/opt/data/downloads/demo video.mp4')

    expect(downloadMedia).toHaveBeenCalledWith(
      'hermes-media://stream/%2Fopt%2Fdata%2Fdownloads%2Fdemo%20video.mp4?gateway=https%3A%2F%2Fgw&profile=garuda'
    )
    expect(api).not.toHaveBeenCalled()
    expect(clickSpy).not.toHaveBeenCalled()
  })

  it('does not expose a token when downloading gateway media', async () => {
    const downloadMedia = vi.fn(async (_url: string) => true)
    vi.stubGlobal('window', { hermesDesktop: { api, downloadMedia }, setTimeout: vi.fn() })
    $connection.set({ authMode: 'token', mode: 'remote', baseUrl: 'https://gw', token: 's e/cret' } as never)

    await downloadGatewayMediaFile('/opt/data/downloads/demo video.mp4')

    expect(downloadMedia).toHaveBeenCalledOnce()
    expect(downloadMedia.mock.calls[0]?.[0]).not.toContain('cret')
  })

  it('streams non-media gateway artifacts through the native downloader', async () => {
    const downloadMedia = vi.fn(async (_url: string) => true)
    vi.stubGlobal('window', { hermesDesktop: { api, downloadMedia }, setTimeout: vi.fn() })
    $connection.set({ authMode: 'oauth', mode: 'remote', baseUrl: 'https://gw', token: '' } as never)

    await downloadGatewayMediaFile('/opt/data/downloads/report.pdf')

    expect(downloadMedia).toHaveBeenCalledWith(
      'hermes-media://stream/%2Fopt%2Fdata%2Fdownloads%2Freport.pdf?gateway=https%3A%2F%2Fgw'
    )
    expect(api).not.toHaveBeenCalled()
    expect(clickSpy).not.toHaveBeenCalled()
  })

  it('rejects when the gateway refuses the file read', async () => {
    api.mockRejectedValueOnce(new Error('403 File is not readable'))

    await expect(downloadGatewayMediaFile('/Users/me/project/report.md')).rejects.toThrow('403')
    expect(clickSpy).not.toHaveBeenCalled()
  })
})
