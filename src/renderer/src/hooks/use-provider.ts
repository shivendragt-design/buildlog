import { useEffect, useState } from 'react'
import { PROVIDER_MODES, type AgentId, type ChatMode, type ChatModel, type ChatOptions } from '@shared/chat'
import type { ProviderStatus } from '@shared/types'
import { getPref, setPref } from '@/lib/prefs'
import { errorText } from './use-ai-job'

const cache = new Map<AgentId, { models: ChatModel[]; at: number }>()

function parseSaved(raw: string | null): Partial<ChatOptions> | null {
  if (!raw) return null
  if (raw.startsWith('{')) {
    try { return JSON.parse(raw) as Partial<ChatOptions> } catch { return null }
  }
  return { model: raw }
}

export function useProvider(agent: AgentId, sessionId?: string, savedOptions?: ChatOptions, cachedModels?: ChatModel[]) {
  const [attempt, retry] = useState(0)
  const [result, setResult] = useState<{ agent: AgentId; error?: string; status?: ProviderStatus; models: ChatModel[] }>()
  const [picked, pick] = useState<Partial<ChatOptions>>({})
  const [connecting, setConnecting] = useState(false)
  const key = 'opts-' + (sessionId ?? agent)
  const legacyKey = 'model-' + (sessionId ?? agent)

  useEffect(() => {
    pick({})
    if (agent === 'claude') {
      setResult(undefined)
      return
    }
    const seed = cache.get(agent)
    if (seed && Date.now() - seed.at < 60_000) {
      setResult({ agent, models: seed.models })
      return
    }
    if (cachedModels?.length) setResult({ agent, models: cachedModels })
    else setResult(undefined)
    let stopped = false
    window.buildlog.providerModels(agent).then((models) => {
      cache.set(agent, { models, at: Date.now() })
      if (!stopped) setResult({ agent, models })
    }, async (e) => {
      let status: ProviderStatus | undefined
      try { status = await window.buildlog.providerStatus(agent) } catch { /* best-effort status lookup */ }
      if (!stopped) setResult({ agent, error: errorText(e), status, models: [] })
    })
    return () => { stopped = true }
  }, [agent, attempt, cachedModels])

  const models = result?.agent === agent ? result.models : (cachedModels ?? [])
  const stored = parseSaved(getPref(key)) ?? parseSaved(getPref(legacyKey)) ?? parseSaved(getPref('opts-' + agent)) ?? parseSaved(getPref('model-' + agent)) ?? savedOptions
  const chosenModel = picked.model ?? stored?.model
  const modelObj = models.find((m) => m.id === chosenModel) ?? models.find((m) => m.isDefault) ?? models[0]
  const model = modelObj?.id ?? ''
  const efforts = modelObj?.efforts
  const chosenEffort = picked.effort ?? stored?.effort ?? modelObj?.defaultEffort
  const effort = efforts?.find((e) => e.id === chosenEffort)?.id ?? (modelObj?.defaultEffort && efforts?.find((e) => e.id === modelObj.defaultEffort)?.id) ?? efforts?.[0]?.id
  const allowedModes = PROVIDER_MODES[agent].map(([id]) => id)
  const rawMode = (picked.mode ?? stored?.mode) as ChatMode | undefined
  // A saved mode from an older provider version must not grant write access.
  const mode: ChatMode = rawMode ? (allowedModes.includes(rawMode) ? rawMode : 'ask') : 'auto'
  const options: ChatOptions = { mode, model, ...(effort && { effort }) }

  const selectOptions = (next: ChatOptions) => {
    pick(next)
    setPref(key, JSON.stringify(next))
    setPref('opts-' + agent, JSON.stringify(next))
  }

  const connect = async () => {
    if (connecting || agent === 'claude') return
    setConnecting(true)
    try {
      const status = await window.buildlog.connectProvider(agent)
      if (status.state === 'ready') {
        cache.delete(agent)
        retry((n) => n + 1)
      } else {
        setResult({ agent, error: status.message, status, models: [] })
      }
    } catch (e) {
      setResult({ agent, error: errorText(e), models: [] })
    } finally {
      setConnecting(false)
    }
  }

  const active = result?.agent === agent ? result : undefined
  const error = active?.error
  const signedOut = active?.status?.state === 'signed-out'

  return {
    models,
    model,
    options,
    loading: agent !== 'claude' && result?.agent !== agent && !models.length,
    error,
    signedOut,
    connecting,
    connect,
    retry: () => {
      cache.delete(agent)
      retry((n) => n + 1)
    },
    select: (id: string) => selectOptions({ ...options, model: id }),
    selectOptions,
  }
}
