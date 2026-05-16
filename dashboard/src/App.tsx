import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import './App.css'

const STORAGE_KEY = 'callboard_api_base'
const ADMIN_TOKEN_KEY = 'callboard_admin_token'
const DEFAULT_STATUS = 'live'
const CALLS_PAGE_SIZE = 50
const TRANSCRIPT_PAGE_SIZE = 200

type CallStatus = 'incoming' | 'live' | 'ended' | 'failed' | string

type CallSummary = {
  call_id: string
  status?: CallStatus
  started_at?: number | null
  ended_at?: number | null
  from_uri?: string | null
  to_uri?: string | null
  conference_name?: string | null
  called_number?: string | null
  caller_number?: string | null
  route_id?: string | null
  prompt_version_id?: string | null
  last_seq?: number | null
  updated_at?: number | null
  provider?: string | null
  created_at?: number | null
}

type TranscriptSegment = {
  seq: number
  ts: number
  speaker?: string
  text: string
}

type CallsResponse = {
  items?: CallSummary[]
  next_cursor?: string | null
}

type CallDetailResponse = {
  call?: CallSummary
  route?: PromptRouteConfig | null
  prompt_version?: PromptVersion | null
  events?: CallEvent[]
  transcript?: TranscriptSegment[]
}

type CallEvent = {
  event_id?: string
  ts?: number
  type?: string
  summary?: string | null
  raw_json?: string | null
}

type CallerGroup = {
  id: string
  name: string
  description?: string | null
  created_at?: number
  updated_at?: number
}

type TranscriptResponse = {
  items?: TranscriptSegment[]
  last_seq?: number
}

type PhoneNumberConfig = {
  id: string
  phone_number: string
  display_name: string
  default_route_id?: string | null
  default_route_name?: string | null
  enabled?: number | boolean
  notes?: string | null
}

type PromptRouteConfig = {
  id: string
  name: string
  called_number?: string | null
  caller_number?: string | null
  priority?: number
  model?: string | null
  voice?: string | null
  reasoning_effort?: string | null
  transcription_model?: string | null
  transcription_delay?: string | null
  turn_detection_type?: string | null
  prompt_template: string
  transfer_target_uri?: string | null
  caller_group_id?: string | null
  enabled?: number | boolean
  latest_version?: number
}

type PromptVersion = {
  id: string
  route_id: string
  version: number
  prompt_template: string
  changed_by?: string | null
  change_note?: string | null
  created_at?: number
}

type OutboundTemplate = {
  template_id: string
  name: string
  instruction_block: string
  is_active?: number | boolean
  is_default?: number | boolean
}

type ConfigResponse = {
  ingress?: {
    mode?: string
    twilio_target?: string
    openai_webhook_url?: string
    legacy_twiml_bridge_url?: string
    notes?: string
  }
  readiness?: Record<string, boolean>
  phone_numbers?: PhoneNumberConfig[]
  prompt_routes?: PromptRouteConfig[]
  caller_groups?: CallerGroup[]
  outbound_templates?: OutboundTemplate[]
}

type RouteForm = {
  id: string
  name: string
  called_number: string
  caller_number: string
  priority: string
  model: string
  voice: string
  reasoning_effort: string
  transcription_model: string
  transcription_delay: string
  turn_detection_type: string
  transfer_target_uri: string
  caller_group_id: string
  enabled: boolean
  prompt_template: string
}

type PhoneForm = {
  id: string
  phone_number: string
  display_name: string
  default_route_id: string
  enabled: boolean
  notes: string
}

type ToastVariant = 'success' | 'error' | 'warning'

type ToastState = {
  message: string
  variant: ToastVariant
} | null

function normalizeBase(value: string): string {
  return value.replace(/\/+$/, '')
}

function trimUri(value: string | null | undefined): string {
  if (!value) return '-'
  return value.replace(/^sip:/, '').replace(/^tel:/, '')
}

function formatDateTime(seconds: number | null | undefined): string {
  if (!seconds) return '-'
  return new Date(seconds * 1000).toLocaleString()
}

function formatSegmentTime(raw: number | string | null | undefined): string {
  if (!raw) return '-'
  const num = Number(raw)
  if (!Number.isFinite(num)) return '-'
  const ms = num < 1e12 ? num * 1000 : num
  return new Date(ms).toLocaleTimeString()
}

function parseSelectedCallFromHash(): string | null {
  const hash = window.location.hash.replace('#', '')
  const match = hash.match(/call=([^&]+)/)
  if (!match) return null
  return decodeURIComponent(match[1])
}

function resolveApiBase(): string {
  const url = new URL(window.location.href)
  const param = url.searchParams.get('api')
  const envBase =
    typeof import.meta.env.VITE_API_BASE === 'string' ? import.meta.env.VITE_API_BASE : ''
  if (param) {
    const normalized = normalizeBase(param)
    localStorage.setItem(STORAGE_KEY, normalized)
    return normalized
  }
  return normalizeBase(localStorage.getItem(STORAGE_KEY) || envBase || '')
}

function isNearBottom(el: HTMLElement | null): boolean {
  if (!el) return true
  return el.scrollHeight - el.scrollTop - el.clientHeight < 120
}

function isTypingElement(el: Element | null): boolean {
  if (!el) return false
  const target = el as HTMLElement
  const tag = target.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable
}

function emptyRouteForm(): RouteForm {
  return {
    id: '',
    name: '',
    called_number: '+16313491666',
    caller_number: '',
    priority: '10',
    model: 'gpt-realtime-2',
    voice: 'marin',
    reasoning_effort: 'low',
    transcription_model: 'gpt-realtime-whisper',
    transcription_delay: 'low',
    turn_detection_type: 'semantic_vad',
    transfer_target_uri: '',
    caller_group_id: '',
    enabled: true,
    prompt_template: '',
  }
}

function routeToForm(route: PromptRouteConfig): RouteForm {
  return {
    id: route.id || '',
    name: route.name || '',
    called_number: route.called_number || '',
    caller_number: route.caller_number || '',
    priority: String(route.priority ?? 100),
    model: route.model || 'gpt-realtime-2',
    voice: route.voice || '',
    reasoning_effort: route.reasoning_effort || 'low',
    transcription_model: route.transcription_model || 'gpt-realtime-whisper',
    transcription_delay: route.transcription_delay || 'low',
    turn_detection_type: route.turn_detection_type || 'semantic_vad',
    transfer_target_uri: route.transfer_target_uri || '',
    caller_group_id: route.caller_group_id || '',
    enabled: route.enabled !== 0 && route.enabled !== false,
    prompt_template: route.prompt_template || '',
  }
}

function emptyPhoneForm(): PhoneForm {
  return {
    id: '',
    phone_number: '+16313491666',
    display_name: 'Personal forwarding number',
    default_route_id: 'personal_forwarding_default',
    enabled: true,
    notes: '',
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const token = localStorage.getItem(ADMIN_TOKEN_KEY)
  const response = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers || {}),
    },
  })

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(text || `Request failed: ${response.status}`)
  }

  return (await response.json()) as T
}

function App() {
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const reconnectTimerRef = useRef<number | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const segmentSetRef = useRef<Set<number>>(new Set())
  const selectedCallRef = useRef<string | null>(parseSelectedCallFromHash())
  const lastSeqRef = useRef(0)
  const nextCursorRef = useRef<string | null>(null)

  const [apiBase, setApiBase] = useState<string>(resolveApiBase)
  const [apiInput, setApiInput] = useState<string>(resolveApiBase)
  const [adminToken, setAdminToken] = useState<string>(() => localStorage.getItem(ADMIN_TOKEN_KEY) || '')
  const [statusFilter, setStatusFilter] = useState<string>(DEFAULT_STATUS)
  const [calls, setCalls] = useState<CallSummary[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [selectedCallId, setSelectedCallId] = useState<string | null>(parseSelectedCallFromHash)
  const [callDetail, setCallDetail] = useState<CallSummary | null>(null)
  const [callEvents, setCallEvents] = useState<CallEvent[]>([])
  const [transcript, setTranscript] = useState<TranscriptSegment[]>([])
  const [partialTranscript, setPartialTranscript] = useState<Record<string, string>>({})
  const [lastSeq, setLastSeq] = useState(0)
  const [isLoadingCalls, setIsLoadingCalls] = useState(false)
  const [isLoadingTranscript, setIsLoadingTranscript] = useState(false)
  const [activeView, setActiveView] = useState<'calls' | 'settings'>('calls')
  const [config, setConfig] = useState<ConfigResponse | null>(null)
  const [configStatus, setConfigStatus] = useState('Not loaded')
  const [routeForm, setRouteForm] = useState<RouteForm>(emptyRouteForm)
  const [phoneForm, setPhoneForm] = useState<PhoneForm>(emptyPhoneForm)
  const [callerGroupForm, setCallerGroupForm] = useState<CallerGroup>({ id: 'default', name: 'Default', description: '' })
  const [routeVersions, setRouteVersions] = useState<PromptVersion[]>([])
  const [configInFlight, setConfigInFlight] = useState(false)
  const [listStatus, setListStatus] = useState('Idle')
  const [wsStatus, setWsStatus] = useState('Disconnected')
  const [actionStatus, setActionStatus] = useState<{ text: string; variant?: ToastVariant }>({
    text: 'Idle',
  })
  const [detailMessage, setDetailMessage] = useState('Pick a call to see details.')
  const [callSearchTerm, setCallSearchTerm] = useState('')
  const [transcriptSearchTerm, setTranscriptSearchTerm] = useState('')
  const [transferTarget, setTransferTarget] = useState('')
  const [promptPatch, setPromptPatch] = useState('')
  const [autoScroll, setAutoScroll] = useState(true)
  const [pendingNewSegments, setPendingNewSegments] = useState(0)
  const [actionInFlight, setActionInFlight] = useState(false)
  const [promptInFlight, setPromptInFlight] = useState(false)
  const [toast, setToast] = useState<ToastState>(null)
  const [isMobile, setIsMobile] = useState(window.matchMedia('(max-width: 900px)').matches)
  const [mobileView, setMobileView] = useState<'calls' | 'transcript'>(
    parseSelectedCallFromHash() && window.matchMedia('(max-width: 900px)').matches
      ? 'transcript'
      : 'calls'
  )

  const showToast = useCallback((message: string, variant: ToastVariant = 'success', timeoutMs = 2600) => {
    setToast({ message, variant })
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current)
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null)
      toastTimerRef.current = null
    }, timeoutMs)
  }, [])

  const apiUrl = useCallback(
    (path: string): string => {
      const normalizedPath = path.startsWith('/') ? path : `/${path}`
      return `${apiBase}${normalizedPath}`
    },
    [apiBase]
  )

  const wsUrl = useCallback(
    (path: string): string => {
      const normalizedPath = path.startsWith('/') ? path : `/${path}`
      const base = (apiBase || window.location.origin).replace(/^http/i, 'ws')
      const url = new URL(`${base}${normalizedPath}`)
      if (adminToken.trim()) {
        url.searchParams.set('admin_token', adminToken.trim())
      }
      return url.toString()
    },
    [apiBase, adminToken]
  )

  const clearPendingSegments = useCallback(() => {
    setPendingNewSegments(0)
  }, [])

  const scrollTranscriptToBottom = useCallback(() => {
    const el = transcriptRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    clearPendingSegments()
  }, [clearPendingSegments])

  const disconnectWebSocket = useCallback(() => {
    if (reconnectTimerRef.current) {
      window.clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    if (wsRef.current) {
      wsRef.current.onopen = null
      wsRef.current.onclose = null
      wsRef.current.onerror = null
      wsRef.current.onmessage = null
      wsRef.current.close()
      wsRef.current = null
    }
    setWsStatus('Disconnected')
  }, [])

  const updateCallInList = useCallback((callId: string, updates: Partial<CallSummary>) => {
    setCalls((prev) => prev.map((item) => (item.call_id === callId ? { ...item, ...updates } : item)))
  }, [])

  const appendSegments = useCallback(
    (segments: TranscriptSegment[]) => {
      if (!segments.length) return

      const shouldScroll = autoScroll && isNearBottom(transcriptRef.current)
      let added = 0
      let addedMaxSeq = lastSeqRef.current

      setTranscript((prev) => {
        const next = [...prev]
        for (const segment of segments) {
          const seq = Number(segment.seq)
          if (!Number.isFinite(seq)) continue
          if (segmentSetRef.current.has(seq)) continue
          segmentSetRef.current.add(seq)
          next.push({ ...segment, seq })
          added += 1
          if (seq > addedMaxSeq) {
            addedMaxSeq = seq
          }
        }
        return next
      })

      if (!added) return
      setLastSeq((prev) => Math.max(prev, addedMaxSeq))

      if (shouldScroll) {
        window.requestAnimationFrame(() => {
          scrollTranscriptToBottom()
        })
      } else {
        setPendingNewSegments((prev) => prev + added)
      }
    },
    [autoScroll, scrollTranscriptToBottom]
  )

  const loadCallDetail = useCallback(
    async (callId: string) => {
      const response = await fetchJson<CallDetailResponse>(apiUrl(`/api/calls/${encodeURIComponent(callId)}`))
      if (!response.call) {
        throw new Error('Call detail is missing in response.')
      }
      setCallDetail(response.call)
      setCallEvents(response.events || [])
      if (response.transcript?.length) {
        appendSegments(response.transcript)
      }
    },
    [apiUrl, appendSegments]
  )

  const loadTranscriptPage = useCallback(
    async (callId: string, afterSeq: number) => {
      if (isLoadingTranscript) return
      setIsLoadingTranscript(true)
      try {
        const data = await fetchJson<TranscriptResponse>(
          apiUrl(
            `/api/calls/${encodeURIComponent(callId)}/transcript?after_seq=${afterSeq}&limit=${TRANSCRIPT_PAGE_SIZE}`
          )
        )
        appendSegments(data.items || [])
        if (typeof data.last_seq === 'number') {
          setCallDetail((prev) => {
            if (!prev || prev.call_id !== callId) return prev
            return { ...prev, last_seq: Math.max(prev.last_seq || 0, data.last_seq || 0) }
          })
        }
      } finally {
        setIsLoadingTranscript(false)
      }
    },
    [apiUrl, appendSegments, isLoadingTranscript]
  )

  const handleWsMessage = useCallback(
    (payload: unknown) => {
      if (!payload || typeof payload !== 'object') return
      const message = payload as Record<string, unknown>
      const type = typeof message.type === 'string' ? message.type : ''

      if (type === 'snapshot') {
        const call = message.call as CallSummary | undefined
        if (call?.call_id) {
          setCallDetail((prev) => ({ ...(prev || {}), ...call }))
          updateCallInList(call.call_id, call)
        }
        const segments = Array.isArray(message.segments)
          ? (message.segments as TranscriptSegment[])
          : []
        appendSegments(segments)
        return
      }

      if (type === 'transcript.segment') {
        const segment = message.segment as TranscriptSegment | undefined
        if (!segment) return
        appendSegments([segment])
        if (segment.speaker) {
          setPartialTranscript((prev) => ({ ...prev, [segment.speaker || 'speaker']: '' }))
        }
        setCallDetail((prev) => {
          if (!prev) return prev
          return { ...prev, last_seq: Math.max(prev.last_seq || 0, segment.seq || 0) }
        })
        if (selectedCallRef.current) {
          updateCallInList(selectedCallRef.current, {
            last_seq: Math.max(callDetail?.last_seq || 0, segment.seq || 0),
            updated_at: Math.floor(Date.now() / 1000),
          })
        }
        return
      }

      if (type === 'transcript.delta') {
        const speaker = String(message.speaker || 'speaker')
        const partial = String(message.partial || message.delta || '')
        setPartialTranscript((prev) => ({ ...prev, [speaker]: partial }))
        return
      }

      if (type === 'call.status') {
        const callId = String(message.call_id || '')
        const status = String(message.status || '')
        const endedAt = typeof message.ended_at === 'number' ? message.ended_at : undefined
        if (!callId || !status) return
        setCallDetail((prev) => {
          if (!prev || prev.call_id !== callId) return prev
          return { ...prev, status, ended_at: endedAt ?? prev.ended_at }
        })
        updateCallInList(callId, { status, ended_at: endedAt })
      }
    },
    [appendSegments, callDetail?.last_seq, updateCallInList]
  )

  const connectWebSocket = useCallback(
    function openSocket(callId: string) {
      disconnectWebSocket()
      const url = wsUrl(`/ws/calls/${encodeURIComponent(callId)}?after_seq=${lastSeqRef.current}`)
      const ws = new WebSocket(url)
      wsRef.current = ws
      setWsStatus('Connecting...')

      ws.onopen = () => {
        setWsStatus('Live')
      }

      ws.onmessage = (event) => {
        try {
          const parsed = JSON.parse(String(event.data))
          handleWsMessage(parsed)
        } catch {
          // Ignore malformed events.
        }
      }

      const scheduleReconnect = () => {
        if (reconnectTimerRef.current || selectedCallRef.current !== callId) return
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null
          if (selectedCallRef.current === callId) {
            openSocket(callId)
          }
        }, 2000)
      }

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null
        }
        setWsStatus('Disconnected')
        scheduleReconnect()
      }

      ws.onerror = () => {
        setWsStatus('Error')
        scheduleReconnect()
      }
    },
    [disconnectWebSocket, handleWsMessage, wsUrl]
  )

  const loadCalls = useCallback(
    async (reset: boolean, statusOverride?: string) => {
      if (isLoadingCalls) return
      if (!reset && !nextCursorRef.current) return

      setIsLoadingCalls(true)
      setListStatus('Loading...')
      try {
        let url = apiUrl(`/api/calls?limit=${CALLS_PAGE_SIZE}`)
        const resolvedStatus = statusOverride ?? statusFilter
        if (resolvedStatus && resolvedStatus !== 'all') {
          url += `&status=${encodeURIComponent(resolvedStatus)}`
        }
        if (!reset && nextCursorRef.current) {
          url += `&cursor=${encodeURIComponent(nextCursorRef.current)}`
        }

        const data = await fetchJson<CallsResponse>(url)
        const items = data.items || []

        setCalls((prev) => (reset ? items : prev.concat(items)))
        const cursor = data.next_cursor || null
        setNextCursor(cursor)
        nextCursorRef.current = cursor
        setListStatus('Ready')
      } catch (err) {
        setListStatus('Error')
        showToast(err instanceof Error ? err.message : 'Failed to load calls.', 'error')
      } finally {
        setIsLoadingCalls(false)
      }
    },
    [apiUrl, isLoadingCalls, showToast, statusFilter]
  )

  const triggerCallAction = useCallback(
    async (action: 'transfer' | 'hangup', payload: Record<string, unknown> = {}) => {
      if (!selectedCallId || actionInFlight) return

      setActionInFlight(true)
      setActionStatus({
        text: action === 'transfer' ? 'Transferring...' : 'Ending call...',
        variant: 'warning',
      })

      try {
        const response = await fetch(apiUrl(`/api/calls/${encodeURIComponent(selectedCallId)}/actions/${action}`), {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            ...(localStorage.getItem(ADMIN_TOKEN_KEY)
              ? { Authorization: `Bearer ${localStorage.getItem(ADMIN_TOKEN_KEY)}` }
              : {}),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        })

        let body: Record<string, unknown> = {}
        const contentType = response.headers.get('content-type') || ''
        if (contentType.includes('application/json')) {
          body = (await response.json().catch(() => ({}))) as Record<string, unknown>
        } else {
          const text = await response.text().catch(() => '')
          body = text ? { message: text } : {}
        }

        if (!response.ok || body.ok === false || body.status === 'error') {
          throw new Error(
            String(
              (body.error as { message?: string } | undefined)?.message ||
                body.message ||
                `Action failed (${response.status})`
            )
          )
        }

        if (action === 'hangup') {
          const endedAt = Math.floor(Date.now() / 1000)
          setCallDetail((prev) => (prev ? { ...prev, status: 'ended', ended_at: endedAt } : prev))
          updateCallInList(selectedCallId, { status: 'ended', ended_at: endedAt })
          setActionStatus({ text: 'Call ended', variant: 'success' })
          showToast('Call ended successfully.', 'success')
        } else {
          setActionStatus({ text: 'Transfer requested', variant: 'success' })
          showToast('Transfer request sent.', 'success')
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Action failed.'
        setActionStatus({ text: 'Action failed', variant: 'error' })
        showToast(message, 'error', 3200)
      } finally {
        setActionInFlight(false)
      }
    },
    [actionInFlight, apiUrl, selectedCallId, showToast, updateCallInList]
  )

  const updateRuntimeInstructions = useCallback(async () => {
    if (!selectedCallId || promptInFlight) return
    const instructions = promptPatch.trim()
    if (!instructions) {
      showToast('Add a prompt patch before sending.', 'warning')
      return
    }

    setPromptInFlight(true)
    try {
      await fetchJson<{ ok?: boolean }>(apiUrl(`/api/calls/${encodeURIComponent(selectedCallId)}/instructions`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instructions }),
      })
      setPromptPatch('')
      showToast('Runtime instructions sent.', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to update instructions.', 'error', 3200)
    } finally {
      setPromptInFlight(false)
    }
  }, [apiUrl, promptInFlight, promptPatch, selectedCallId, showToast])

  const loadRouteVersions = useCallback(
    async (routeId: string) => {
      if (!routeId) {
        setRouteVersions([])
        return
      }
      const data = await fetchJson<{ items?: PromptVersion[] }>(
        apiUrl(`/api/prompt-routes/${encodeURIComponent(routeId)}/versions?limit=12`)
      )
      setRouteVersions(data.items || [])
    },
    [apiUrl]
  )

  const loadConfig = useCallback(async () => {
    setConfigStatus('Loading...')
    try {
      const data = await fetchJson<ConfigResponse>(apiUrl('/api/config'))
      setConfig(data)
      setConfigStatus('Ready')
      const primaryRoute =
        data.prompt_routes?.find((route) => route.id === 'personal_forwarding_default') ||
        data.prompt_routes?.[0]
      if (primaryRoute) {
        setRouteForm(routeToForm(primaryRoute))
        await loadRouteVersions(primaryRoute.id)
      }
      const primaryPhone =
        data.phone_numbers?.find((phone) => phone.phone_number === '+16313491666') ||
        data.phone_numbers?.[0]
      if (primaryPhone) {
        setPhoneForm({
          id: primaryPhone.id || '',
          phone_number: primaryPhone.phone_number || '',
          display_name: primaryPhone.display_name || '',
          default_route_id: primaryPhone.default_route_id || '',
          enabled: primaryPhone.enabled !== 0 && primaryPhone.enabled !== false,
          notes: primaryPhone.notes || '',
        })
      }
    } catch (err) {
      setConfigStatus('Error')
      showToast(err instanceof Error ? err.message : 'Failed to load configuration.', 'error', 3600)
    }
  }, [apiUrl, loadRouteVersions, showToast])

  const selectRouteForEdit = useCallback(
    (route: PromptRouteConfig) => {
      setRouteForm(routeToForm(route))
      void loadRouteVersions(route.id)
    },
    [loadRouteVersions]
  )

  const selectPhoneForEdit = useCallback((phone: PhoneNumberConfig) => {
    setPhoneForm({
      id: phone.id || '',
      phone_number: phone.phone_number || '',
      display_name: phone.display_name || '',
      default_route_id: phone.default_route_id || '',
      enabled: phone.enabled !== 0 && phone.enabled !== false,
      notes: phone.notes || '',
    })
  }, [])

  const savePhoneNumber = useCallback(async () => {
    if (configInFlight) return
    setConfigInFlight(true)
    try {
      const existing = config?.phone_numbers?.some((phone) => phone.id === phoneForm.id)
      await fetchJson<{ ok?: boolean }>(
        apiUrl(existing && phoneForm.id ? `/api/phone-numbers/${encodeURIComponent(phoneForm.id)}` : '/api/phone-numbers'),
        {
          method: existing ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(phoneForm),
        }
      )
      showToast('Phone number saved.', 'success')
      await loadConfig()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save phone number.', 'error', 3600)
    } finally {
      setConfigInFlight(false)
    }
  }, [apiUrl, config?.phone_numbers, configInFlight, loadConfig, phoneForm, showToast])

  const saveCallerGroup = useCallback(async () => {
    if (configInFlight) return
    if (!callerGroupForm.id.trim() || !callerGroupForm.name.trim()) {
      showToast('Caller group ID and name are required.', 'warning')
      return
    }
    setConfigInFlight(true)
    try {
      await fetchJson<{ ok?: boolean }>(apiUrl('/api/caller-groups'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(callerGroupForm),
      })
      showToast('Caller group saved.', 'success')
      await loadConfig()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save caller group.', 'error', 3600)
    } finally {
      setConfigInFlight(false)
    }
  }, [apiUrl, callerGroupForm, configInFlight, loadConfig, showToast])

  const savePromptRoute = useCallback(async () => {
    if (configInFlight) return
    setConfigInFlight(true)
    try {
      const existing = config?.prompt_routes?.some((route) => route.id === routeForm.id)
      const payload = {
        ...routeForm,
        priority: Number(routeForm.priority || 100),
        called_number: routeForm.called_number.trim() || null,
        caller_number: routeForm.caller_number.trim() || null,
        transfer_target_uri: routeForm.transfer_target_uri.trim() || null,
        caller_group_id: routeForm.caller_group_id.trim() || null,
      }
      await fetchJson<{ ok?: boolean }>(
        apiUrl(existing && routeForm.id ? `/api/prompt-routes/${encodeURIComponent(routeForm.id)}` : '/api/prompt-routes'),
        {
          method: existing ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      )
      showToast('Prompt route saved.', 'success')
      await loadConfig()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save prompt route.', 'error', 4200)
    } finally {
      setConfigInFlight(false)
    }
  }, [apiUrl, config?.prompt_routes, configInFlight, loadConfig, routeForm, showToast])

  const exportTranscript = useCallback(
    (format: 'json' | 'csv') => {
      if (!callDetail) return

      let content = ''
      let filename = ''
      let mime = ''
      if (format === 'json') {
        content = JSON.stringify({ call: callDetail, transcript }, null, 2)
        filename = `${callDetail.call_id || 'call'}-transcript.json`
        mime = 'application/json'
      } else {
        const lines = ['seq,ts,speaker,text']
        transcript.forEach((segment) => {
          const safeText = (segment.text || '').replace(/"/g, '""')
          lines.push(`${segment.seq},${segment.ts},${segment.speaker || ''},"${safeText}"`)
        })
        content = lines.join('\n')
        filename = `${callDetail.call_id || 'call'}-transcript.csv`
        mime = 'text/csv'
      }

      const blob = new Blob([content], { type: mime })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
    },
    [callDetail, transcript]
  )

  const actionableCall =
    Boolean(selectedCallId && callDetail) && callDetail?.status !== 'ended' && callDetail?.status !== 'failed'
  const actionButtonsDisabled = !actionableCall || actionInFlight

  const filteredCalls = useMemo(() => {
    if (!callSearchTerm) return calls
    return calls.filter((call) => {
      const callId = (call.call_id || '').toLowerCase()
      const from = trimUri(call.from_uri).toLowerCase()
      const to = trimUri(call.to_uri).toLowerCase()
      return callId.includes(callSearchTerm) || from.includes(callSearchTerm) || to.includes(callSearchTerm)
    })
  }, [callSearchTerm, calls])

  const callSummary = useMemo(() => {
    return calls.reduce(
      (acc, call) => {
        if (call.status === 'live') acc.live += 1
        else if (call.status === 'incoming') acc.incoming += 1
        else if (call.status === 'ended') acc.ended += 1
        return acc
      },
      { live: 0, incoming: 0, ended: 0 }
    )
  }, [calls])

  const filteredTranscript = useMemo(() => {
    if (!transcriptSearchTerm) return transcript
    return transcript.filter((segment) =>
      (segment.text || '').toLowerCase().includes(transcriptSearchTerm)
    )
  }, [transcript, transcriptSearchTerm])

  const callSubtitle = callDetail
    ? `Last update: ${formatDateTime(callDetail.updated_at)} | Seq: ${callDetail.last_seq || 0}`
    : detailMessage

  const canLoadMoreCalls = Boolean(nextCursor)
  const canLoadMoreTranscript = Boolean(callDetail) && lastSeq < (callDetail?.last_seq || 0)

  useEffect(() => {
    selectedCallRef.current = selectedCallId
  }, [selectedCallId])

  useEffect(() => {
    lastSeqRef.current = lastSeq
  }, [lastSeq])

  useEffect(() => {
    nextCursorRef.current = nextCursor
  }, [nextCursor])

  useEffect(() => {
    const handler = () => {
      const mobile = window.matchMedia('(max-width: 900px)').matches
      setIsMobile(mobile)
      if (!mobile) {
        setMobileView('calls')
      }
    }
    window.addEventListener('resize', handler)
    return () => window.removeEventListener('resize', handler)
  }, [])

  useEffect(() => {
    if (selectedCallId) {
      const url = new URL(window.location.href)
      url.hash = `call=${encodeURIComponent(selectedCallId)}`
      history.replaceState(null, '', url.toString())
    }
  }, [selectedCallId])

  useEffect(() => {
    void loadCalls(true)
    const poller = window.setInterval(() => {
      void loadCalls(true)
    }, 5000)
    return () => window.clearInterval(poller)
  }, [loadCalls])

  useEffect(() => {
    void loadConfig()
  }, [loadConfig])

  useEffect(() => {
    disconnectWebSocket()

    if (!selectedCallId) {
      setCallDetail(null)
      setCallEvents([])
      setTranscript([])
      setPartialTranscript({})
      setLastSeq(0)
      setTransferTarget('')
      setPromptPatch('')
      setPendingNewSegments(0)
      setTransferTarget('')
      setPromptPatch('')
      segmentSetRef.current.clear()
      setDetailMessage('Pick a call to see details.')
      return
    }

    if (isMobile) {
      setMobileView('transcript')
    }

    let cancelled = false
    setDetailMessage('Loading call details...')
    setCallDetail(null)
    setCallEvents([])
    setTranscript([])
    setPartialTranscript({})
    setLastSeq(0)
    setPendingNewSegments(0)
    segmentSetRef.current.clear()

    ;(async () => {
      try {
        await loadCallDetail(selectedCallId)
        if (cancelled) return
        await loadTranscriptPage(selectedCallId, 0)
        if (cancelled) return
        connectWebSocket(selectedCallId)
      } catch (err) {
        if (!cancelled) {
          setDetailMessage('Failed to load call details.')
          showToast(err instanceof Error ? err.message : 'Failed to load call details.', 'error')
        }
      }
    })()

    return () => {
      cancelled = true
      disconnectWebSocket()
    }
  }, [
    connectWebSocket,
    disconnectWebSocket,
    isMobile,
    loadCallDetail,
    loadTranscriptPage,
    selectedCallId,
    showToast,
  ])

  useEffect(() => {
    const el = transcriptRef.current
    if (!el) return
    const onScroll = () => {
      if (isNearBottom(el)) {
        clearPendingSegments()
      }
    }
    el.addEventListener('scroll', onScroll)
    return () => el.removeEventListener('scroll', onScroll)
  }, [clearPendingSegments])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isTypingElement(document.activeElement)) return
      if (event.key === '/') {
        event.preventDefault()
        const searchInput = document.getElementById('transcriptSearchInput')
        if (searchInput instanceof HTMLInputElement) {
          searchInput.focus()
        }
        return
      }
      if ((event.key === 'r' || event.key === 'R') && !event.metaKey && !event.ctrlKey) {
        event.preventDefault()
        if (selectedCallRef.current) {
          connectWebSocket(selectedCallRef.current)
          showToast('Reconnecting stream...', 'warning', 1600)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [connectWebSocket, showToast])

  useEffect(
    () => () => {
      disconnectWebSocket()
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current)
      }
    },
    [disconnectWebSocket]
  )

  return (
    <div className={`page ${isMobile ? (mobileView === 'transcript' ? 'view-transcript' : 'view-calls') : ''}`}>
      <header className="topbar">
        <div className="brand">
          <div className="logo-mark">CB</div>
          <div>
            <div className="brand-title">Callboard</div>
            <div className="brand-subtitle">Live call list + transcript console</div>
          </div>
        </div>
        <div className="controls">
          <div className="view-switch">
            <button
              className={`button ghost ${activeView === 'calls' ? 'active' : ''}`}
              onClick={() => setActiveView('calls')}
            >
              Live console
            </button>
            <button
              className={`button ghost ${activeView === 'settings' ? 'active' : ''}`}
              onClick={() => {
                setActiveView('settings')
                void loadConfig()
              }}
            >
              Configuration
            </button>
          </div>
          <label className="control">
            <span>API base</span>
            <input
              value={apiInput}
              onChange={(event) => setApiInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                const value = normalizeBase(apiInput.trim())
                localStorage.setItem(STORAGE_KEY, value)
                setApiBase(value)
              }}
              placeholder="Same origin, or https://your-worker.workers.dev"
            />
          </label>
          <label className="control">
            <span>Admin token</span>
            <input
              type="password"
              value={adminToken}
              onChange={(event) => {
                const value = event.target.value
                setAdminToken(value)
                if (value) localStorage.setItem(ADMIN_TOKEN_KEY, value)
                else localStorage.removeItem(ADMIN_TOKEN_KEY)
              }}
              placeholder="Required for API + live stream"
            />
          </label>
          <label className="control">
            <span>Status</span>
            <select
              value={statusFilter}
              onChange={(event) => {
                const value = event.target.value
                setStatusFilter(value)
                nextCursorRef.current = null
                setNextCursor(null)
                void loadCalls(true, value)
              }}
            >
              <option value="live">Live</option>
              <option value="ended">Ended</option>
              <option value="all">All</option>
            </select>
          </label>
          <button className="button" onClick={() => void loadCalls(true)}>
            Refresh
          </button>
        </div>
      </header>

      {isMobile && activeView === 'calls' && (
        <div className="mobile-tabs">
          <button
            className={`button ghost ${mobileView === 'calls' ? 'active' : ''}`}
            onClick={() => setMobileView('calls')}
          >
            Calls
          </button>
          <button
            className={`button ghost ${mobileView === 'transcript' ? 'active' : ''}`}
            onClick={() => setMobileView('transcript')}
          >
            Transcript
          </button>
        </div>
      )}

      {activeView === 'settings' ? (
        <main className="settings-layout">
          <section className="panel settings-panel">
            <div className="panel-header">
              <div>
                <h2>Production routing</h2>
                <p className="muted">Target architecture: Twilio SIP trunk dials OpenAI SIP; OpenAI calls this Worker webhook.</p>
              </div>
              <div className={`status-pill ${configStatus === 'Error' ? 'error' : configStatus === 'Ready' ? 'success' : 'warning'}`}>
                {configStatus}
              </div>
            </div>
            <div className="settings-grid">
              <div className="config-card wide">
                <div className="config-label">Twilio SIP trunk target</div>
                <code>{config?.ingress?.twilio_target || 'sip:$OPENAI_PROJECT_ID@sip.api.openai.com;transport=tls'}</code>
                <p className="muted">{config?.ingress?.notes || 'Configure this in Twilio Elastic SIP Trunking, not as a Twilio voice webhook.'}</p>
              </div>
              <div className="config-card">
                <div className="config-label">OpenAI webhook URL</div>
                <code>{config?.ingress?.openai_webhook_url || `${window.location.origin}/openai/webhook`}</code>
              </div>
              <div className="config-card">
                <div className="config-label">Legacy TwiML bridge</div>
                <code>{config?.ingress?.legacy_twiml_bridge_url || `${window.location.origin}/twilio/inbound/voice`}</code>
                <p className="muted">Fallback only. Do not use this for the new inbound SIP trunk flow.</p>
              </div>
              <div className="config-card">
                <div className="config-label">Readiness</div>
                <div className="readiness-list">
                  {Object.entries(config?.readiness || {}).map(([key, value]) => (
                    <span key={key} className={`summary-pill ${value ? 'ok' : 'missing'}`}>
                      {key.replaceAll('_', ' ')}: {value ? 'set' : 'missing'}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          </section>

          <section className="panel settings-panel">
            <div className="panel-header">
              <div>
                <h2>Phone numbers</h2>
                <p className="muted">Register numbers that OpenAI reports in SIP To headers and map them to default routes.</p>
              </div>
              <button className="button ghost" onClick={() => setPhoneForm(emptyPhoneForm())}>
                New number
              </button>
            </div>
            <div className="settings-columns">
              <div className="config-list">
                {(config?.phone_numbers || []).map((phone) => (
                  <button key={phone.id} className="config-row" onClick={() => selectPhoneForEdit(phone)}>
                    <strong>{phone.phone_number}</strong>
                    <span>{phone.display_name}</span>
                    <small>{phone.enabled === 0 || phone.enabled === false ? 'disabled' : 'enabled'} · route {phone.default_route_id || '-'}</small>
                  </button>
                ))}
              </div>
              <div className="config-form">
                <label>
                  <span>ID</span>
                  <input value={phoneForm.id} onChange={(event) => setPhoneForm((prev) => ({ ...prev, id: event.target.value }))} />
                </label>
                <label>
                  <span>Phone number</span>
                  <input value={phoneForm.phone_number} onChange={(event) => setPhoneForm((prev) => ({ ...prev, phone_number: event.target.value }))} />
                </label>
                <label>
                  <span>Display name</span>
                  <input value={phoneForm.display_name} onChange={(event) => setPhoneForm((prev) => ({ ...prev, display_name: event.target.value }))} />
                </label>
                <label>
                  <span>Default route</span>
                  <select value={phoneForm.default_route_id} onChange={(event) => setPhoneForm((prev) => ({ ...prev, default_route_id: event.target.value }))}>
                    <option value="">None</option>
                    {(config?.prompt_routes || []).map((route) => (
                      <option key={route.id} value={route.id}>
                        {route.name} ({route.id})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="span-2">
                  <span>Notes</span>
                  <textarea value={phoneForm.notes} onChange={(event) => setPhoneForm((prev) => ({ ...prev, notes: event.target.value }))} />
                </label>
                <label className="toggle span-2">
                  <input type="checkbox" checked={phoneForm.enabled} onChange={(event) => setPhoneForm((prev) => ({ ...prev, enabled: event.target.checked }))} />
                  <span>Enabled</span>
                </label>
                <button className="button" disabled={configInFlight} onClick={() => void savePhoneNumber()}>
                  Save number
                </button>
              </div>
            </div>
          </section>

          <section className="panel settings-panel">
            <div className="panel-header">
              <div>
                <h2>Caller groups</h2>
                <p className="muted">Group callers for route matching and future per-group policies.</p>
              </div>
              <button className="button ghost" onClick={() => setCallerGroupForm({ id: '', name: '', description: '' })}>
                New group
              </button>
            </div>
            <div className="settings-columns">
              <div className="config-list">
                {(config?.caller_groups || []).map((group) => (
                  <button key={group.id} className="config-row" onClick={() => setCallerGroupForm(group)}>
                    <strong>{group.name}</strong>
                    <span>{group.id}</span>
                    <small>{group.description || 'No description'}</small>
                  </button>
                ))}
              </div>
              <div className="config-form">
                <label>
                  <span>Group ID</span>
                  <input value={callerGroupForm.id} onChange={(event) => setCallerGroupForm((prev) => ({ ...prev, id: event.target.value }))} />
                </label>
                <label>
                  <span>Name</span>
                  <input value={callerGroupForm.name} onChange={(event) => setCallerGroupForm((prev) => ({ ...prev, name: event.target.value }))} />
                </label>
                <label className="span-2">
                  <span>Description</span>
                  <textarea value={callerGroupForm.description || ''} onChange={(event) => setCallerGroupForm((prev) => ({ ...prev, description: event.target.value }))} />
                </label>
                <button className="button" disabled={configInFlight} onClick={() => void saveCallerGroup()}>
                  Save group
                </button>
              </div>
            </div>
          </section>

          <section className="panel settings-panel route-panel">
            <div className="panel-header">
              <div>
                <h2>Prompt routes</h2>
                <p className="muted">Routes are selected by called number first, then optional caller number. Each save creates a prompt version.</p>
              </div>
              <button className="button ghost" onClick={() => { setRouteForm(emptyRouteForm()); setRouteVersions([]) }}>
                New route
              </button>
            </div>
            <div className="settings-columns route-columns">
              <div className="config-list">
                {(config?.prompt_routes || []).map((route) => (
                  <button key={route.id} className={`config-row ${routeForm.id === route.id ? 'active' : ''}`} onClick={() => selectRouteForEdit(route)}>
                    <strong>{route.name}</strong>
                    <span>{route.called_number || 'global'} {route.caller_number ? `← ${route.caller_number}` : ''}</span>
                    <small>priority {route.priority ?? 100} · v{route.latest_version || 0} · {route.enabled === 0 || route.enabled === false ? 'disabled' : 'enabled'}</small>
                  </button>
                ))}
              </div>
              <div className="config-form route-form">
                <label>
                  <span>Route ID</span>
                  <input value={routeForm.id} onChange={(event) => setRouteForm((prev) => ({ ...prev, id: event.target.value }))} />
                </label>
                <label>
                  <span>Name</span>
                  <input value={routeForm.name} onChange={(event) => setRouteForm((prev) => ({ ...prev, name: event.target.value }))} />
                </label>
                <label>
                  <span>Called number</span>
                  <input value={routeForm.called_number} onChange={(event) => setRouteForm((prev) => ({ ...prev, called_number: event.target.value }))} />
                </label>
                <label>
                  <span>Caller number override</span>
                  <input value={routeForm.caller_number} onChange={(event) => setRouteForm((prev) => ({ ...prev, caller_number: event.target.value }))} placeholder="Optional exact caller match" />
                </label>
                <label>
                  <span>Caller group</span>
                  <select value={routeForm.caller_group_id} onChange={(event) => setRouteForm((prev) => ({ ...prev, caller_group_id: event.target.value }))}>
                    <option value="">None</option>
                    {(config?.caller_groups || []).map((group) => (
                      <option key={group.id} value={group.id}>
                        {group.name} ({group.id})
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>Priority</span>
                  <input value={routeForm.priority} onChange={(event) => setRouteForm((prev) => ({ ...prev, priority: event.target.value }))} />
                </label>
                <label>
                  <span>Transfer target</span>
                  <input value={routeForm.transfer_target_uri} onChange={(event) => setRouteForm((prev) => ({ ...prev, transfer_target_uri: event.target.value }))} placeholder="tel:+1... or sip:agent@example.com" />
                </label>
                <label>
                  <span>Model</span>
                  <input value={routeForm.model} onChange={(event) => setRouteForm((prev) => ({ ...prev, model: event.target.value }))} />
                </label>
                <label>
                  <span>Voice</span>
                  <input value={routeForm.voice} onChange={(event) => setRouteForm((prev) => ({ ...prev, voice: event.target.value }))} />
                </label>
                <label>
                  <span>Reasoning effort</span>
                  <input value={routeForm.reasoning_effort} onChange={(event) => setRouteForm((prev) => ({ ...prev, reasoning_effort: event.target.value }))} />
                </label>
                <label>
                  <span>Input transcription</span>
                  <input value={routeForm.transcription_model} onChange={(event) => setRouteForm((prev) => ({ ...prev, transcription_model: event.target.value }))} />
                </label>
                <label>
                  <span>Transcription delay</span>
                  <input value={routeForm.transcription_delay} onChange={(event) => setRouteForm((prev) => ({ ...prev, transcription_delay: event.target.value }))} />
                </label>
                <label>
                  <span>Turn detection</span>
                  <input value={routeForm.turn_detection_type} onChange={(event) => setRouteForm((prev) => ({ ...prev, turn_detection_type: event.target.value }))} />
                </label>
                <label className="span-2 prompt-editor">
                  <span>Prompt instructions</span>
                  <textarea value={routeForm.prompt_template} onChange={(event) => setRouteForm((prev) => ({ ...prev, prompt_template: event.target.value }))} />
                </label>
                <label className="toggle span-2">
                  <input type="checkbox" checked={routeForm.enabled} onChange={(event) => setRouteForm((prev) => ({ ...prev, enabled: event.target.checked }))} />
                  <span>Enabled</span>
                </label>
                <button className="button" disabled={configInFlight} onClick={() => void savePromptRoute()}>
                  Save route
                </button>
              </div>
            </div>
            <div className="version-strip">
              <strong>Prompt versions</strong>
              {routeVersions.length ? (
                routeVersions.map((version) => (
                  <span key={version.id} className="summary-pill">
                    v{version.version} · {formatDateTime(version.created_at)} · {version.changed_by || 'system'}
                  </span>
                ))
              ) : (
                <span className="muted">No versions loaded.</span>
              )}
            </div>
          </section>
        </main>
      ) : (
      <main className="layout">
        <section className="panel list-panel">
          <div className="panel-header">
            <div>
              <h2>Calls</h2>
              <p className="muted">Select a call to stream transcripts in real time.</p>
            </div>
            <div className={`status-pill ${listStatus === 'Error' ? 'error' : ''}`}>{listStatus}</div>
          </div>

          <div className="list-toolbar">
            <input
              value={callSearchTerm}
              onChange={(event) => setCallSearchTerm(event.target.value.trim().toLowerCase())}
              placeholder="Search phone / call id"
            />
            <div className="summary-row">
              <span className="summary-pill">Live {callSummary.live}</span>
              <span className="summary-pill">Incoming {callSummary.incoming}</span>
              <span className="summary-pill">Ended {callSummary.ended}</span>
            </div>
          </div>

          <div className="call-list">
            {!filteredCalls.length ? (
              <div className="empty-state">
                {calls.length ? 'No calls match this filter.' : 'No calls yet. Incoming calls will appear here.'}
              </div>
            ) : (
              filteredCalls.map((call) => (
                <button
                  key={call.call_id}
                  className={`call-card ${selectedCallId === call.call_id ? 'active' : ''}`}
                  onClick={() => setSelectedCallId(call.call_id)}
                >
                  <span className={`badge ${call.status || 'unknown'}`}>{call.status || 'unknown'}</span>
                  <h3>{trimUri(call.from_uri)}</h3>
                  <div className="meta-line">To {trimUri(call.to_uri || call.called_number)}</div>
                  <div className="meta-line">Started {formatDateTime(call.started_at)}</div>
                  <div className="meta-line">Updated {formatDateTime(call.updated_at || call.started_at)}</div>
                </button>
              ))
            )}
          </div>

          <div className="panel-footer">
            <button
              className="button ghost"
              disabled={!canLoadMoreCalls || isLoadingCalls}
              onClick={() => void loadCalls(false)}
            >
              Load more
            </button>
            <div className="muted">
              {filteredCalls.length === calls.length
                ? `${calls.length} calls`
                : `${filteredCalls.length} shown · ${calls.length} total`}
            </div>
          </div>
        </section>

        <section className="panel detail-panel">
          <div className="panel-header">
            <div>
              <h2>Transcript</h2>
              <p className="muted">{callSubtitle}</p>
            </div>
            <div className="detail-actions">
              <input
                id="transcriptSearchInput"
                value={transcriptSearchTerm}
                onChange={(event) => setTranscriptSearchTerm(event.target.value.trim().toLowerCase())}
                placeholder="Search transcript"
              />
              <button className="button ghost" onClick={() => exportTranscript('json')}>
                Export JSON
              </button>
              <button className="button ghost" onClick={() => exportTranscript('csv')}>
                Export CSV
              </button>
            </div>
          </div>

          <div className="call-meta">
            <div className="meta-card">
              <div className="meta-label">Call ID</div>
              <div className="meta-value">{callDetail?.call_id || '-'}</div>
            </div>
            <div className="meta-card">
              <div className="meta-label">Status</div>
              <div className="meta-value">{callDetail?.status || '-'}</div>
            </div>
            <div className="meta-card">
              <div className="meta-label">From</div>
              <div className="meta-value">{trimUri(callDetail?.from_uri)}</div>
            </div>
            <div className="meta-card">
              <div className="meta-label">To</div>
              <div className="meta-value">{trimUri(callDetail?.to_uri)}</div>
            </div>
            <div className="meta-card">
              <div className="meta-label">Started</div>
              <div className="meta-value">{formatDateTime(callDetail?.started_at)}</div>
            </div>
            <div className="meta-card">
              <div className="meta-label">Ended</div>
              <div className="meta-value">{formatDateTime(callDetail?.ended_at)}</div>
            </div>
            <div className="meta-card">
              <div className="meta-label">Route</div>
              <div className="meta-value">{callDetail?.route_id || '-'}</div>
            </div>
            <div className="meta-card">
              <div className="meta-label">Prompt version</div>
              <div className="meta-value">{callDetail?.prompt_version_id || '-'}</div>
            </div>
          </div>

          <div className="runtime-panel">
            <label className="runtime-field transfer-field">
              <span>Transfer target</span>
              <input
                value={transferTarget}
                onChange={(event) => setTransferTarget(event.target.value)}
                placeholder="Route default, tel:+14155550123, or sip:user@example.com"
              />
            </label>
            <label className="runtime-field prompt-field">
              <span>Runtime prompt patch</span>
              <textarea
                value={promptPatch}
                onChange={(event) => setPromptPatch(event.target.value)}
                placeholder="Add one-call context, e.g. caller is asking about a specific order."
              />
            </label>
            <button
              className="button"
              disabled={!selectedCallId || promptInFlight || !promptPatch.trim()}
              onClick={() => void updateRuntimeInstructions()}
            >
              Send prompt
            </button>
          </div>

          <div className="transcript-wrap">
            <div ref={transcriptRef} className="transcript">
              {!filteredTranscript.length ? (
                <div className="empty-state">No transcript segments yet.</div>
              ) : (
                filteredTranscript.map((segment) => (
                  <div key={`${segment.seq}-${segment.ts}`} className={`segment speaker-${segment.speaker || 'system'}`}>
                    <div className="segment-meta">
                      <span>
                        {segment.speaker || 'system'} · seq {segment.seq}
                      </span>
                      <span>{formatSegmentTime(segment.ts)}</span>
                    </div>
                    <div className="segment-text">{segment.text}</div>
                  </div>
                ))
              )}
              {Object.entries(partialTranscript)
                .filter(([, text]) => text.trim())
                .map(([speaker, text]) => (
                  <div key={`partial-${speaker}`} className={`segment speaker-${speaker} partial`}>
                    <div className="segment-meta">
                      <span>{speaker} · live</span>
                      <span>streaming</span>
                    </div>
                    <div className="segment-text">{text}</div>
                  </div>
                ))}
            </div>
            {pendingNewSegments > 0 && (
              <button className="button jump-latest" onClick={scrollTranscriptToBottom}>
                Jump to latest ({pendingNewSegments})
              </button>
            )}
          </div>

          {callEvents.length > 0 && (
            <div className="event-strip">
              <strong>Events</strong>
              {callEvents.slice(0, 8).map((event, index) => (
                <span key={event.event_id || `${event.type}-${index}`} className="summary-pill">
                  {formatSegmentTime(event.ts)} · {event.type || 'event'} · {event.summary || ''}
                </span>
              ))}
            </div>
          )}

          <div className="panel-footer detail-footer">
            <div className="footer-left">
              <button
                className="button ghost"
                disabled={!canLoadMoreTranscript || isLoadingTranscript || !selectedCallId}
                onClick={() => {
                  if (!selectedCallId) return
                  void loadTranscriptPage(selectedCallId, lastSeq)
                }}
              >
                Load more
              </button>
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={autoScroll}
                  onChange={(event) => {
                    setAutoScroll(event.target.checked)
                    if (event.target.checked) {
                      scrollTranscriptToBottom()
                    }
                  }}
                />
                <span>Auto-scroll</span>
              </label>
            </div>
            <div className="footer-right">
              <button
                className="button ghost"
                disabled={actionButtonsDisabled}
                onClick={() => {
                  const reason = window.prompt('Optional transfer reason:', '')
                  if (reason === null) return
                  const payload: Record<string, string> = {}
                  if (reason.trim()) payload.reason = reason.trim()
                  if (transferTarget.trim()) payload.target_uri = transferTarget.trim()
                  void triggerCallAction('transfer', payload)
                }}
              >
                Transfer
              </button>
              <button
                className="button danger"
                disabled={actionButtonsDisabled}
                onClick={() => {
                  const confirmed = window.confirm('End this call now?')
                  if (!confirmed) return
                  void triggerCallAction('hangup')
                }}
              >
                End call
              </button>
              <button
                className="button"
                disabled={!selectedCallId}
                onClick={() => {
                  if (!selectedCallId) return
                  connectWebSocket(selectedCallId)
                  showToast('Reconnecting stream...', 'warning', 1600)
                }}
              >
                Reconnect
              </button>
              <div className={`status-pill ${actionStatus.variant || ''}`}>{actionStatus.text}</div>
              <div className={`status-pill ${wsStatus === 'Error' ? 'error' : ''}`}>{wsStatus}</div>
            </div>
          </div>
        </section>
      </main>
      )}

      {toast && <div className={`toast ${toast.variant}`}>{toast.message}</div>}
    </div>
  )
}

export default App
