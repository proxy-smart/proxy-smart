import { describe, it, expect } from 'bun:test'
import { initializeServer } from '../src/init'

describe('initializeServer', () => {
  it('returns after a failed attempt and keeps reconciling in the background until it succeeds', async () => {
    const outcomes = [false, false, true]
    let calls = 0
    const waits: number[] = []
    const pending: Array<() => void> = []
    let settled!: () => void
    const done = new Promise<void>((resolve) => { settled = resolve })

    await initializeServer({
      attempt: async () => {
        const ok = outcomes[calls++] ?? true
        if (ok) settled()
        return ok
      },
      sleep: (ms) => new Promise<void>((resolve) => { waits.push(ms); pending.push(resolve) }),
      random: () => 0.5,
    })
    expect(calls).toBe(1)

    while (calls < 3) {
      await Bun.sleep(0)
      pending.shift()?.()
    }
    await done
    expect(waits).toEqual([7_500, 15_000])
  })

  it('does not retry once the first attempt succeeds', async () => {
    let calls = 0
    let slept = false
    await initializeServer({ attempt: async () => { calls++; return true }, sleep: async () => { slept = true } })
    await Bun.sleep(0)
    expect(calls).toBe(1)
    expect(slept).toBe(false)
  })
})
