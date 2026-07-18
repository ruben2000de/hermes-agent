import { link, lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { normalizeRemoteBaseUrl } from './connection-config'

export interface RemoteMediaConnection {
  authMode?: 'oauth' | 'token'
  baseUrl: string
  mode?: 'local' | 'remote'
  source?: string
  token?: null | string
}

export interface RemoteMediaTarget {
  filePath: string
  gatewayBaseUrl: string
  profile?: string
}

interface RemoteMediaFetchers {
  oauthFetch: (url: string, init?: RequestInit) => Promise<Response>
  tokenFetch: (url: string, init?: RequestInit) => Promise<Response>
}

interface RemoteMediaRequest {
  headers: Headers
  signal?: AbortSignal
  url: string
}

interface RemoteMediaRuntime extends RemoteMediaFetchers {
  resolveConnection: (profile?: string) => Promise<RemoteMediaConnection>
}

const WINDOWS_INVALID_FILENAME_CHARS = new Set('<>:"/\\|?*')
const WINDOWS_RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i
const REMOTE_MEDIA_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000

function safeLocalFileName(filePath: string): string {
  const remoteName = path.win32.basename(path.posix.basename(filePath)) || 'media'

  const sanitized = [...remoteName]
    .map(char => {
      const codePoint = char.codePointAt(0) ?? 0

      return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) || WINDOWS_INVALID_FILENAME_CHARS.has(char)
        ? '_'
        : char
    })
    .join('')
    .replace(/[. ]+$/g, '')

  const fileName = sanitized && sanitized !== '.' && sanitized !== '..' ? sanitized : 'media'
  const deviceStem = fileName.split('.', 1)[0]?.replace(/[. ]+$/g, '') || ''

  return WINDOWS_RESERVED_DEVICE_NAME.test(deviceStem) ? `_${fileName}` : fileName
}

export async function serveRemoteMediaRequest(
  request: RemoteMediaRequest,
  runtime: RemoteMediaRuntime
): Promise<Response> {
  const target = parseRemoteMediaTarget(request.url)
  const connection = await runtime.resolveConnection(target.profile)

  return proxyRemoteMedia(target, connection, request.headers, runtime, request.signal)
}

export async function saveRemoteMediaToFile(
  rawUrl: string,
  destination: string,
  runtime: RemoteMediaRuntime
): Promise<true> {
  await rejectExistingDestination(destination)

  const temporary = await downloadRemoteMediaToTemporaryFile(rawUrl, path.dirname(destination), runtime)

  try {
    await link(temporary.filePath, destination)

    return true
  } finally {
    await rm(temporary.directory, { force: true, recursive: true }).catch(() => undefined)
  }
}

interface TemporaryDownload {
  directory: string
  filePath: string
}

async function rejectExistingDestination(destination: string): Promise<void> {
  // Fast-fail only; the final hard link is the authoritative atomic no-overwrite check.
  try {
    await lstat(destination)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return
    }

    throw error
  }

  const error = new Error(`Download destination already exists: ${destination}`) as NodeJS.ErrnoException

  error.code = 'EEXIST'
  throw error
}

async function downloadRemoteMediaToTemporaryFile(
  rawUrl: string,
  directory: string,
  runtime: RemoteMediaRuntime
): Promise<TemporaryDownload> {
  await mkdir(directory, { recursive: true })

  const temporaryDirectory = await mkdtemp(path.join(directory, '.hermes-download-'))
  const temporaryFile = path.join(temporaryDirectory, 'payload')
  let output: Awaited<ReturnType<typeof open>> | undefined

  try {
    output = await open(temporaryFile, 'wx')

    const signal = AbortSignal.timeout(REMOTE_MEDIA_DOWNLOAD_TIMEOUT_MS)
    const response = await serveRemoteMediaRequest(new Request(rawUrl, { signal }), runtime)

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`Remote media download failed with HTTP ${response.status}`)
    }

    if (!response.body) {
      throw new Error('Remote media download returned no body')
    }

    await pipeline(Readable.fromWeb(response.body as any), output.createWriteStream(), { signal })
    output = undefined
  } catch (error) {
    await output?.close().catch(() => undefined)
    await rm(temporaryDirectory, { force: true, recursive: true }).catch(() => undefined)

    throw error
  }

  return { directory: temporaryDirectory, filePath: temporaryFile }
}

export async function saveRemoteMediaToDirectory(
  rawUrl: string,
  directory: string,
  runtime: RemoteMediaRuntime
): Promise<string> {
  const target = parseRemoteMediaTarget(rawUrl)
  const fileName = safeLocalFileName(target.filePath)
  const ext = path.extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName

  await mkdir(directory, { recursive: true })
  const temporary = await downloadRemoteMediaToTemporaryFile(rawUrl, directory, runtime)

  try {
    for (let index = 0; index < 1000; index += 1) {
      const suffix = index ? ` (${index})` : ''
      const destination = path.join(directory, `${stem}${suffix}${ext}`)

      try {
        await link(temporary.filePath, destination)

        return destination
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error
        }
      }
    }

    throw new Error('No available download filename')
  } finally {
    await rm(temporary.directory, { force: true, recursive: true }).catch(() => undefined)
  }
}

export function parseRemoteMediaTarget(rawUrl: string): RemoteMediaTarget {
  const url = new URL(rawUrl)

  if (url.protocol !== 'hermes-media:' || url.hostname !== 'stream') {
    throw new Error('Invalid remote media protocol URL')
  }

  const rawGatewayBaseUrl = url.searchParams.get('gateway')

  if (!rawGatewayBaseUrl) {
    throw new Error('Remote media gateway is required')
  }

  const parsedGateway = new URL(rawGatewayBaseUrl)

  if (parsedGateway.username || parsedGateway.password) {
    throw new Error('Remote media gateway credentials are not allowed')
  }

  const gatewayBaseUrl = normalizeRemoteBaseUrl(rawGatewayBaseUrl)
  const filePath = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
  const profile = String(url.searchParams.get('profile') || '').trim()
  const absolutePath = filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath) || filePath.startsWith('\\\\')

  if (!absolutePath || filePath.includes('\0')) {
    throw new Error('Remote media path must be absolute')
  }

  return {
    filePath,
    gatewayBaseUrl,
    ...(profile ? { profile } : {})
  }
}

function remoteDownloadUrl(target: RemoteMediaTarget, connection: RemoteMediaConnection): string {
  const requestedBaseUrl = normalizeRemoteBaseUrl(target.gatewayBaseUrl)
  const connectionBaseUrl = normalizeRemoteBaseUrl(connection.baseUrl)

  if (connection.mode !== 'remote' || requestedBaseUrl !== connectionBaseUrl) {
    throw new Error('Remote media gateway is outside the active connection scope')
  }

  const profile = target.profile && connection.source !== 'profile' ? `&profile=${encodeURIComponent(target.profile)}` : ''

  return `${connectionBaseUrl}/api/files/download?path=${encodeURIComponent(target.filePath)}${profile}`
}

export async function proxyRemoteMedia(
  target: RemoteMediaTarget,
  connection: RemoteMediaConnection,
  requestHeaders: Headers,
  fetchers: RemoteMediaFetchers,
  signal?: AbortSignal
): Promise<Response> {
  const headers = new Headers()

  for (const name of ['Range', 'If-Range']) {
    const value = requestHeaders.get(name)

    if (value) {
      headers.set(name, value)
    }
  }

  const url = remoteDownloadUrl(target, connection)

  if (connection.authMode === 'oauth') {
    return fetchers.oauthFetch(url, {
      credentials: 'include',
      headers,
      redirect: 'error',
      signal
    })
  }

  if (connection.authMode === 'token' && connection.token) {
    headers.set('X-Hermes-Session-Token', connection.token)

    return fetchers.tokenFetch(url, { headers, redirect: 'error', signal })
  }

  throw new Error('Unsupported remote media authentication mode')
}
