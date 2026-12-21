import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { PlanLimitsSection } from '@/components/usage/meter'
import { time } from '@/lib/format'

vi.mock('@/components/providers', () => ({ useEnabledProviders: () => ['claude', 'chatgpt'] }))
vi.mock('@/hooks/use-usage', () => ({
  useProviderLimits: () => ({
    claude: { at: Date.now(), limits: [{ id: 'five_hour', name: 'Other provider', used: 0.8, resets: null }] },
    chatgpt: { at: Date.now(), limits: [
      { id: 'five_hour', name: '5-hour limit', used: 0.25, resets: Date.now() + 3600000 },
      { id: 'seven_day', name: 'Weekly limit', used: 0.5, resets: Date.now() + 3 * 86400000 },
    ] },
  }),
}))

afterEach(() => { vi.useRealTimers() })

it('shows both reset times only in the selected provider view and keeps the overview brief', () => {
  vi.useFakeTimers()
  const now = Date.now()
  const detail = renderToStaticMarkup(<PlanLimitsSection agent="chatgpt" />)
  expect(detail).toContain('5-hour limit')
  expect(detail).toContain('Weekly limit')
  expect(detail).toContain(time(now + 3600000))
  expect(detail).toContain(time(now + 3 * 86400000))
  expect(detail).not.toContain('Other provider')
  const overview = renderToStaticMarkup(<PlanLimitsSection />)
  expect(overview).toContain('Details')
  expect(overview).not.toContain('Resets')
})
