import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deriveMediaFallbackUrl, r2Monitor } from '@/lib/media-fallback'
import type { Diet } from '../types'
import { DietFormDialog } from './diet-form-dialog'

// MF-ADM-5: the fallback only lives in the rendered `src`; the form keeps and sends the
// original presigned URL.

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}))
vi.mock('@/lib/api', () => ({ api }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), info: vi.fn(), error: vi.fn(), warning: vi.fn() },
}))

const R2 =
  'https://exom-media.acc.r2.cloudflarestorage.com/diets/meals/pollo.webp?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc'

const envelope = (data: unknown) => ({ data: { data } })
const oats = {
  id: 'ing-1',
  name: 'Avena',
  icon: null,
  calories_per_100g: 380,
  protein_per_100g: 13,
  carbs_per_100g: 66,
  fat_per_100g: 7,
  is_active: true,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
}

const diet = {
  id: 'd-1',
  name: 'Definición A',
  tags: [],
  total_calories: 2000,
  total_protein_g: 150,
  total_carbs_g: 200,
  total_fat_g: 60,
  is_active: true,
  created_by: null,
  created_at: '2026-01-15T12:00:00Z',
  updated_at: '2026-01-15T12:00:00Z',
  group_id: null,
  group: null,
  meals: [
    {
      id: 'm-1',
      type: 'LUNCH',
      name: 'Pollo con arroz',
      image_url: R2,
      calories: 450,
      protein_g: 30,
      carbs_g: 50,
      fat_g: 12,
      nutritional_badges: [],
      order: 0,
      ingredients: [{ id: 'mi-1', quantity: 80, unit: 'g', grams_equivalent: 80, ingredient: oats }],
      variants: [],
    },
  ],
} as unknown as Diet

const fetchMock = vi.fn<typeof fetch>()

describe('DietFormDialog with an R2 meal image behind a block', () => {
  beforeEach(() => {
    for (const fn of Object.values(api)) fn.mockReset()
    api.get.mockImplementation((url: string) => {
      if (url === '/diets/tags') return Promise.resolve(envelope({ tags: [] }))
      if (url === '/diets/nutritional-badges') return Promise.resolve(envelope({ nutritional_badges: [] }))
      if (url === '/ingredients') {
        return Promise.resolve(envelope({ data: [oats], total: 1, totalPages: 1, page: 1, limit: 200 }))
      }
      return Promise.resolve(envelope([]))
    })
    api.put.mockResolvedValue(envelope(diet))
    Element.prototype.scrollTo = vi.fn()
    Element.prototype.scrollIntoView = vi.fn()
    fetchMock.mockReset()
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    vi.stubGlobal('fetch', fetchMock)
    r2Monitor.reset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    r2Monitor.reset()
  })

  it('renders the fallback but submits the original meals.*.image_url', async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <DietFormDialog open onOpenChange={vi.fn()} diet={diet} />
      </QueryClientProvider>
    )
    await screen.findByDisplayValue('Definición A')
    await waitFor(() => expect(screen.queryByText('Ingrediente no encontrado')).toBeNull())

    const preview = screen.getByRole('img', { name: 'Imagen de la comida' })
    expect(preview.getAttribute('src')).toBe(R2)
    fireEvent.error(preview)
    await waitFor(() =>
      expect(screen.getByRole('img', { name: 'Imagen de la comida' }).getAttribute('src')).toBe(
        deriveMediaFallbackUrl(R2)
      )
    )
    // The field still shows the stored value, not the fallback.
    expect(screen.getByText(R2)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }))

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1))
    const [url, payload] = api.put.mock.calls[0] as [string, { meals: Array<{ image_url?: string }> }]
    expect(url).toBe('/diets/d-1')
    expect(payload.meals[0].image_url).toBe(R2)
    expect(JSON.stringify(payload)).not.toContain('/media/r2')
  })
})
