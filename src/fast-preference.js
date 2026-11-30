import { createRequire } from 'node:module'

const { z } = createRequire(import.meta.resolve('@deepseek-ai/dsh-llm'))('zod')

export const FAST_DOMAIN = {
  name: 'codex_subscribe_fast', version: 1, tables: {},
  global: { schema: z.object({ enabled: z.boolean() }).strict(), initial: { enabled: false } },
}

export async function openFastPreference(storageDomain) {
  const domain = await storageDomain.open(FAST_DOMAIN)
  let enabled = domain.global.get().enabled
  let tail = Promise.resolve(), closing
  return {
    enabled: () => enabled,
    save(value) {
      if (closing) return Promise.reject(new Error('Fast mode preference is closed'))
      const next = tail.then(async () => {
        await domain.global.set({ enabled: value })
        enabled = value
      })
      tail = next.catch(() => {})
      return next
    },
    close() { return closing ??= tail.then(() => domain.close()) },
  }
}
