import { describe, expect, it } from 'vitest'
import { normalizeForAnthropic } from './anthropic'

describe('normalizeForAnthropic', () => {
  it('keeps what the business wrote first: the customer is answering it', () => {
    const out = normalizeForAnthropic([
      { role: 'assistant', content: 'Please send your location' },
      { role: 'user', content: 'the blue house' },
      { role: 'user', content: 'near the mosque' },
    ])
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(out[1].content).toBe('Please send your location')
    expect(out[2].content).toContain('the blue house')
    expect(out[2].content).toContain('near the mosque')
  })

  it('leaves a chat the customer opened alone', () => {
    const chat = [
      { role: 'user' as const, content: 'hi' },
      { role: 'assistant' as const, content: 'hello' },
      { role: 'user' as const, content: 'price?' },
    ]
    expect(normalizeForAnthropic(chat)).toEqual(chat)
  })

  it('always has a customer turn to answer', () => {
    for (const messages of [[], [{ role: 'assistant' as const, content: 'hello' }]]) {
      const out = normalizeForAnthropic(messages)
      expect(out).toHaveLength(1)
      expect(out[0].role).toBe('user')
    }
  })
})
