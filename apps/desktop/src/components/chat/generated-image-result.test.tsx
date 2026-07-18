import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { $connection } from '@/store/session'

import { GeneratedImage } from './generated-image-result'

vi.mock('@/components/chat/image-generation-placeholder', () => ({ DiffusionCanvas: () => null }))
vi.mock('@/components/chat/zoomable-image', () => ({ ImageActionButton: () => null, ImageLightbox: () => null }))

let originalHermesDesktop: typeof window.hermesDesktop

describe('GeneratedImage remote fallback', () => {
  beforeEach(() => {
    originalHermesDesktop = window.hermesDesktop
    $connection.set({ baseUrl: 'https://gateway.example', mode: 'remote' } as never)
  })

  afterEach(() => {
    $connection.set(null)
    Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: originalHermesDesktop, writable: true })
  })

  it('reports when the failed preview fallback cannot fetch the remote file', async () => {
    const api = vi.fn().mockRejectedValue(new Error('gateway read failed'))

    Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api }, writable: true })
    const { container } = render(<GeneratedImage result={{ image: '/opt/data/generated/cat.png', success: true }} />)
    const openImage = await screen.findByRole('link', { name: /open image: cat\.png/i })

    fireEvent.click(openImage)

    await waitFor(() => {
      expect(container.textContent).toContain('Image download failed')
    })
    expect(api).toHaveBeenCalledTimes(2)
  })
})
