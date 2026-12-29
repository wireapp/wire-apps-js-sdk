/*
 * Wire
 * Copyright (C) 2026 Wire Swiss GmbH
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see http://www.gnu.org/licenses/.
 */

import {Agent as HttpAgent} from 'node:http'
import {Agent as HttpsAgent} from 'node:https'
import {WebSocket} from 'ws'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {WireAppSdk} from '../../src/WireAppSdk.js'
import {WebSocketClient} from '../../src/core/WebSocketClient.js'
import {HttpClient} from '../../src/core/HttpClient.js'
import {EventRouter} from '../../src/core/event/EventRouter.js'
import {NotificationsService} from '../../src/service/NotificationsService.js'
import {AppProperties} from '../../src/service/AppProperties.js'
import type {MlsFallbackStrategy} from '../../src/service/MlsFallbackStrategy.js'
import type {PendingProposalScheduler} from '../../src/service/PendingProposalScheduler.js'
import type {EventResponse} from '../../src/api/response/EventResponse.js'
import type {WireEventsHandler} from '../../src/core/WireEventsHandler.js'
import {TeamMemberJoinEventProcessor} from '../../src/core/event/TeamMemberJoinEventProcessor.js'
import {QualifiedId} from '../../src/model/QualifiedId.js'
import {TeamId} from '../../src/model/TeamId.js'

vi.mock('ws', () => {
  const MockWebSocket = vi.fn(function (this: typeof mockWebSocket) {
    this.onopen = null
    this.onmessage = null
    this.onerror = null
    this.onclose = null
    this.close = vi.fn()
    this.ping = vi.fn()
    this.terminate = vi.fn(() => this.onclose?.())
    this.on = vi.fn()
    this.off = vi.fn()
    this.readyState = 1
    mockWebSocket = this as any
  })
  return {WebSocket: Object.assign(MockWebSocket, {OPEN: 1})}
})

const makeEventBuffer = (event: Partial<EventResponse>): Buffer => Buffer.from(JSON.stringify(event), 'utf-8')

const makeMessageEvent = (data: Buffer): MessageEvent => ({data}) as MessageEvent

const NOTIFICATION_ID_1 = 'notification-id-1'
const NOTIFICATION_ID_2 = 'notification-id-2'

const makeNotification = (id: string, transient = false): EventResponse =>
  ({id, transient, payload: []}) as unknown as EventResponse

let mockHttpClient: HttpClient
let mockEventRouter: EventRouter
let mockNotificationsService: NotificationsService
let mockAppProperties: AppProperties
let mockPendingProposalScheduler: PendingProposalScheduler
let mockMlsFallbackStrategy: MlsFallbackStrategy
let mockWebSocket: {
  onopen: (() => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onerror: ((error: Event) => void) | null
  onclose: (() => void) | null
  close: ReturnType<typeof vi.fn>
  ping: ReturnType<typeof vi.fn>
  terminate: ReturnType<typeof vi.fn>
  on: ReturnType<typeof vi.fn>
  off: ReturnType<typeof vi.fn>
  readyState: number
}

beforeEach(() => {
  vi.clearAllMocks()

  mockHttpClient = {
    getCachedAccessToken: vi.fn().mockReturnValue('access-token'),
    refreshAccessToken: vi.fn().mockResolvedValue(undefined)
  } as any

  mockEventRouter = {
    route: vi.fn().mockResolvedValue(undefined)
  } as any

  mockNotificationsService = {
    getLastNotificationId: vi.fn().mockResolvedValue(null),
    getPaginatedNotifications: vi.fn().mockResolvedValue({
      notifications: [],
      has_more: false
    })
  } as any

  mockAppProperties = {
    getDeviceId: vi.fn().mockReturnValue('device-id'),
    getApplicationQualifiedId: vi.fn(),
    setLastNotificationId: vi.fn()
  } as any

  mockPendingProposalScheduler = {start: vi.fn(), stop: vi.fn()} as any
  mockMlsFallbackStrategy = {startScheduledVerifications: vi.fn(), stopScheduledVerifications: vi.fn()} as any

  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
})

const makeClient = () =>
  new WebSocketClient(
    'https://wire.com',
    mockHttpClient,
    mockNotificationsService,
    mockAppProperties,
    mockEventRouter,
    mockPendingProposalScheduler,
    mockMlsFallbackStrategy,
    'MyApp/1.0'
  )

// Uses microtasks only — works correctly whether or not fake timers are active
const flushPromises = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

// Cleanly stops a connected client and awaits the connect loop to exit
const stopClient = async (client: WebSocketClient, connectPromise: Promise<void>) => {
  client.close()
  mockWebSocket.onclose!()
  await connectPromise
}

describe('WebSocketClient', () => {
  describe('proxy configuration', () => {
    beforeEach(() => {
      for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy']) {
        vi.stubEnv(name, undefined)
      }
    })

    afterEach(() => vi.unstubAllEnvs())

    it.each([
      ['https://wire.com', 'HTTPS_PROXY', HttpsAgent],
      ['ws://wire.com', 'HTTP_PROXY', HttpAgent]
    ] as const)('uses the native proxy agent for %s', async (host, variable, Agent) => {
      vi.stubEnv(variable, 'http://proxy.example.com:8080')
      vi.stubEnv('NO_PROXY', 'localhost,wire.com')
      const client = new WebSocketClient(
        host,
        mockHttpClient,
        mockNotificationsService,
        mockAppProperties,
        mockEventRouter,
        mockPendingProposalScheduler,
        mockMlsFallbackStrategy,
        'MyApp/1.0'
      )
      const loop = client.connect()
      await flushPromises()
      const options = vi.mocked(WebSocket).mock.calls[0]![1] as WebSocket.ClientOptions
      expect(options.agent).toBeInstanceOf(Agent)
      expect(options.handshakeTimeout).toBe(30_000)
      expect(options.headers).toEqual({'User-Agent': 'MyApp/1.0'})
      expect(options.agent).toHaveProperty('options.proxyEnv', {
        [variable]: 'http://proxy.example.com:8080',
        NO_PROXY: 'localhost,wire.com'
      })
      await stopClient(client, loop)
    })

    it('uses direct connections by default and rechecks lowercase proxy settings on reconnect', async () => {
      vi.useFakeTimers()
      vi.stubEnv('HTTP_PROXY', 'http://plain.example.com')
      const client = makeClient()
      const loop = client.connect()
      await flushPromises()
      expect(WebSocket).toHaveBeenCalledWith(expect.any(String), {
        handshakeTimeout: 30_000,
        headers: {'User-Agent': 'MyApp/1.0'}
      })
      vi.stubEnv('HTTPS_PROXY', 'http://other.example.com')
      vi.stubEnv('https_proxy', 'http://proxy.example.com')
      vi.stubEnv('no_proxy', 'localhost')
      mockWebSocket.onclose!()
      await vi.advanceTimersByTimeAsync(1000)
      const options = vi.mocked(WebSocket).mock.calls[1]![1] as WebSocket.ClientOptions
      expect(options.handshakeTimeout).toBe(30_000)
      expect(options.headers).toEqual({'User-Agent': 'MyApp/1.0'})
      expect(options.agent).toHaveProperty('options.proxyEnv', {
        HTTPS_PROXY: 'http://proxy.example.com',
        NO_PROXY: 'localhost'
      })
      await stopClient(client, loop)
    })
  })

  describe('syncMissedNotifications', () => {
    it('should route all notifications from a single page', async () => {
      const notifications = [makeNotification(NOTIFICATION_ID_1), makeNotification(NOTIFICATION_ID_2)]

      vi.mocked(mockNotificationsService.getPaginatedNotifications).mockResolvedValueOnce({
        has_more: false,
        notifications: notifications,
        time: new Date()
      })

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await stopClient(client, connectPromise)

      expect(mockEventRouter.route).toHaveBeenCalledTimes(2)
      expect(mockEventRouter.route).toHaveBeenCalledWith(notifications[0])
      expect(mockEventRouter.route).toHaveBeenCalledWith(notifications[1])
    })

    it('should paginate until has_more is false', async () => {
      const page1 = [makeNotification(NOTIFICATION_ID_1)]
      const page2 = [makeNotification(NOTIFICATION_ID_2)]

      vi.mocked(mockNotificationsService.getPaginatedNotifications)
        .mockResolvedValueOnce({notifications: page1, has_more: true, time: new Date()})
        .mockResolvedValueOnce({notifications: page2, has_more: false, time: new Date()})

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await stopClient(client, connectPromise)

      expect(mockNotificationsService.getPaginatedNotifications).toHaveBeenCalledTimes(2)
      expect(mockEventRouter.route).toHaveBeenCalledTimes(2)
    })

    it('should update lastNotificationId after each page', async () => {
      const page1 = [makeNotification(NOTIFICATION_ID_1)]
      const page2 = [makeNotification(NOTIFICATION_ID_2)]

      vi.mocked(mockNotificationsService.getPaginatedNotifications)
        .mockResolvedValueOnce({notifications: page1, has_more: true, time: new Date()})
        .mockResolvedValueOnce({notifications: page2, has_more: false, time: new Date()})

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await stopClient(client, connectPromise)

      expect(mockAppProperties.setLastNotificationId).toHaveBeenCalledWith(NOTIFICATION_ID_1)
      expect(mockAppProperties.setLastNotificationId).toHaveBeenCalledWith(NOTIFICATION_ID_2)
    })

    it('should pass lastNotificationId from AppProperties into first paginated request', async () => {
      const LAST_KNOWN_ID = 'last-known-notification-id'
      vi.mocked(mockNotificationsService.getLastNotificationId).mockResolvedValue(LAST_KNOWN_ID)

      vi.mocked(mockNotificationsService.getPaginatedNotifications).mockResolvedValueOnce({
        notifications: [],
        has_more: false,
        time: new Date()
      })

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await stopClient(client, connectPromise)

      expect(mockNotificationsService.getPaginatedNotifications).toHaveBeenCalledWith(LAST_KNOWN_ID)
    })

    it('should continue processing other notifications if one fails to route', async () => {
      const notifications = [makeNotification(NOTIFICATION_ID_1), makeNotification(NOTIFICATION_ID_2)]

      vi.mocked(mockNotificationsService.getPaginatedNotifications).mockResolvedValueOnce({
        notifications,
        has_more: false,
        time: new Date()
      })

      vi.mocked(mockEventRouter.route)
        .mockRejectedValueOnce(new Error('routing failed'))
        .mockResolvedValueOnce(undefined)

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await stopClient(client, connectPromise)

      expect(mockEventRouter.route).toHaveBeenCalledTimes(2)
    })
  })

  describe('handleEvent', () => {
    it('converts JSON timestamps before routing events', async () => {
      const time = '2026-09-28T12:00:00.000Z'
      const event = {
        id: NOTIFICATION_ID_1,
        transient: false,
        payload: [
          {
            type: 'conversation.mls-message-add',
            time,
            data: 'encrypted',
            qualified_conversation: {id: 'conversation-id', domain: 'wire.com'},
            qualified_from: {id: 'user-id', domain: 'wire.com'}
          }
        ]
      }
      const client = makeClient()
      const connectPromise = client.connect()
      await flushPromises()
      await mockWebSocket.onopen!()
      await mockWebSocket.onmessage!(makeMessageEvent(Buffer.from(JSON.stringify(event))))
      await stopClient(client, connectPromise)

      expect(mockEventRouter.route).toHaveBeenCalledWith({
        ...event,
        payload: [{...event.payload[0], time: new Date(time)}]
      })
    })

    it('routes events with unparseable timestamps as their original strings', async () => {
      const client = makeClient()
      const connectPromise = client.connect()
      await flushPromises()
      await mockWebSocket.onopen!()

      const event = {
        id: NOTIFICATION_ID_1,
        transient: false,
        payload: [{type: 'conversation.delete', time: 'invalid'}]
      }
      await mockWebSocket.onmessage!(makeMessageEvent(Buffer.from(JSON.stringify(event))))

      expect(mockEventRouter.route).toHaveBeenCalledWith(event)
      expect(mockAppProperties.setLastNotificationId).toHaveBeenCalledWith(NOTIFICATION_ID_1)
      await stopClient(client, connectPromise)
    })

    it.each([null, 123])('does not route or acknowledge non-string timestamps: %s', async (time) => {
      const client = makeClient()
      const connectPromise = client.connect()
      await flushPromises()
      await mockWebSocket.onopen!()
      vi.mocked(mockAppProperties.setLastNotificationId).mockClear()

      const event = {id: NOTIFICATION_ID_1, transient: false, payload: [{type: 'conversation.delete', time}]}
      await mockWebSocket.onmessage!(makeMessageEvent(Buffer.from(JSON.stringify(event))))

      expect(mockEventRouter.route).not.toHaveBeenCalled()
      expect(mockAppProperties.setLastNotificationId).not.toHaveBeenCalled()

      await mockWebSocket.onmessage!(makeMessageEvent(makeEventBuffer(makeNotification(NOTIFICATION_ID_2))))
      expect(mockEventRouter.route).toHaveBeenCalledTimes(1)
      await stopClient(client, connectPromise)
    })

    it('should route a valid non-transient event', async () => {
      const event = makeNotification(NOTIFICATION_ID_1)

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await mockWebSocket.onmessage!(makeMessageEvent(makeEventBuffer(event)))
      await stopClient(client, connectPromise)

      expect(mockEventRouter.route).toHaveBeenCalledWith(expect.objectContaining({id: NOTIFICATION_ID_1}))
    })

    it('should route transient events', async () => {
      const event = makeNotification(NOTIFICATION_ID_1, true)

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await mockWebSocket.onmessage!(makeMessageEvent(makeEventBuffer(event)))
      await stopClient(client, connectPromise)

      expect(mockEventRouter.route).toHaveBeenCalledTimes(1)
      expect(mockEventRouter.route).toHaveBeenCalledWith(expect.objectContaining({id: NOTIFICATION_ID_1}))
    })

    it('should not update lastNotificationId after routing a transient event', async () => {
      const event = makeNotification(NOTIFICATION_ID_1, true)

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await mockWebSocket.onmessage!(makeMessageEvent(makeEventBuffer(event)))
      await stopClient(client, connectPromise)

      expect(mockAppProperties.setLastNotificationId).not.toHaveBeenCalled()
    })

    it('should not affect deduplication of events processed during sync when a transient event is received', async () => {
      const notification = makeNotification(NOTIFICATION_ID_1)
      const transientEvent = makeNotification(NOTIFICATION_ID_2, true)

      vi.mocked(mockNotificationsService.getPaginatedNotifications).mockResolvedValueOnce({
        notifications: [notification],
        has_more: false,
        time: new Date()
      })

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()

      await mockWebSocket.onmessage!(makeMessageEvent(makeEventBuffer(transientEvent)))
      await mockWebSocket.onmessage!(makeMessageEvent(makeEventBuffer(notification)))

      await stopClient(client, connectPromise)

      expect(mockEventRouter.route).toHaveBeenCalledTimes(2)
      expect(mockEventRouter.route).toHaveBeenNthCalledWith(1, notification)
      expect(mockEventRouter.route).toHaveBeenNthCalledWith(2, expect.objectContaining({id: NOTIFICATION_ID_2}))
    })

    it('should call onTeamMemberJoined when a transient team.member-join event is received', async () => {
      const wireEventsHandler = {
        onTeamMemberJoined: vi.fn().mockResolvedValue(undefined)
      } as unknown as WireEventsHandler
      vi.mocked(mockAppProperties.getApplicationQualifiedId).mockReturnValue(new QualifiedId('app-id', 'wire.com'))
      mockEventRouter = new EventRouter([new TeamMemberJoinEventProcessor(mockAppProperties, wireEventsHandler)])

      const event = {
        id: NOTIFICATION_ID_1,
        transient: true,
        payload: [
          {
            type: 'team.member-join',
            team: 'team-id',
            time: '2026-11-18T14:08:27.000Z',
            data: {user: 'user-id'}
          }
        ]
      }

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await mockWebSocket.onmessage!(makeMessageEvent(Buffer.from(JSON.stringify(event))))
      await stopClient(client, connectPromise)

      expect(wireEventsHandler.onTeamMemberJoined).toHaveBeenCalledTimes(1)
      expect(wireEventsHandler.onTeamMemberJoined).toHaveBeenCalledWith(
        new QualifiedId('user-id', 'wire.com'),
        new TeamId('team-id')
      )
      expect(mockAppProperties.setLastNotificationId).not.toHaveBeenCalled()
    })

    it('should deduplicate events already processed during sync', async () => {
      const notification = makeNotification(NOTIFICATION_ID_1)

      vi.mocked(mockNotificationsService.getPaginatedNotifications).mockResolvedValueOnce({
        notifications: [notification],
        has_more: false,
        time: new Date()
      })

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()

      await mockWebSocket.onmessage!(makeMessageEvent(makeEventBuffer(notification)))

      await stopClient(client, connectPromise)

      expect(mockEventRouter.route).toHaveBeenCalledTimes(1)
    })

    it('should update lastNotificationId after routing a live event', async () => {
      const event = makeNotification(NOTIFICATION_ID_1)

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await mockWebSocket.onmessage!(makeMessageEvent(makeEventBuffer(event)))
      await stopClient(client, connectPromise)

      expect(mockAppProperties.setLastNotificationId).toHaveBeenCalledWith(NOTIFICATION_ID_1)
    })
  })

  describe('message buffering during sync', () => {
    it('should buffer messages received during sync and process them after', async () => {
      let resolveSync!: () => void
      const syncPromise = new Promise<void>((res) => (resolveSync = res))

      vi.mocked(mockNotificationsService.getPaginatedNotifications).mockReturnValueOnce(
        syncPromise.then(() => ({notifications: [], has_more: false, time: new Date()}))
      )

      const event = makeNotification(NOTIFICATION_ID_1)

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      const openPromise = mockWebSocket.onopen!()

      await mockWebSocket.onmessage!(makeMessageEvent(makeEventBuffer(event)))

      expect(mockEventRouter.route).not.toHaveBeenCalled()

      resolveSync()
      await openPromise

      expect(mockEventRouter.route).toHaveBeenCalledTimes(1)
      expect(mockEventRouter.route).toHaveBeenCalledWith(expect.objectContaining({id: NOTIFICATION_ID_1}))

      await stopClient(client, connectPromise)
    })
  })

  describe('MLS timers', () => {
    it('should start only after missed and buffered events are processed', async () => {
      const missed = makeNotification(NOTIFICATION_ID_1)
      vi.mocked(mockNotificationsService.getPaginatedNotifications).mockResolvedValueOnce({
        has_more: false,
        notifications: [missed],
        time: new Date()
      })
      const client = makeClient()
      const connectPromise = client.connect()
      await flushPromises()

      const opened = mockWebSocket.onopen!()
      mockWebSocket.onmessage!(makeMessageEvent(makeEventBuffer(makeNotification(NOTIFICATION_ID_2))))
      expect(mockPendingProposalScheduler.start).not.toHaveBeenCalled()
      expect(mockMlsFallbackStrategy.startScheduledVerifications).not.toHaveBeenCalled()
      await opened

      expect(mockEventRouter.route).toHaveBeenCalledTimes(2)
      expect(mockPendingProposalScheduler.start).toHaveBeenCalledOnce()
      expect(mockMlsFallbackStrategy.startScheduledVerifications).toHaveBeenCalledOnce()
      expect(vi.mocked(mockPendingProposalScheduler.start).mock.invocationCallOrder[0]!).toBeGreaterThan(
        vi.mocked(mockEventRouter.route).mock.invocationCallOrder[1]!
      )
      await stopClient(client, connectPromise)
    })

    it('should pause when the connection is lost', async () => {
      vi.useFakeTimers()
      const client = makeClient()
      const connectPromise = client.connect()
      await flushPromises()
      await mockWebSocket.onopen!()
      expect(mockPendingProposalScheduler.stop).not.toHaveBeenCalled()
      expect(mockMlsFallbackStrategy.stopScheduledVerifications).not.toHaveBeenCalled()

      mockWebSocket.onclose!()

      expect(mockPendingProposalScheduler.stop).toHaveBeenCalledOnce()
      expect(mockMlsFallbackStrategy.stopScheduledVerifications).toHaveBeenCalledOnce()
      client.close()
      await connectPromise
    })

    it('should not start when closed while syncing', async () => {
      const client = makeClient()
      const connectPromise = client.connect()
      await flushPromises()

      const opened = mockWebSocket.onopen!()
      await stopClient(client, connectPromise)
      await opened

      expect(mockPendingProposalScheduler.stop).toHaveBeenCalled()
      expect(mockMlsFallbackStrategy.stopScheduledVerifications).toHaveBeenCalled()
      expect(mockPendingProposalScheduler.start).not.toHaveBeenCalled()
      expect(mockMlsFallbackStrategy.startScheduledVerifications).not.toHaveBeenCalled()
    })
  })

  describe('close', () => {
    it('should close the websocket when connected', async () => {
      const client = makeClient()
      const connectPromise = client.connect()
      await flushPromises()

      await stopClient(client, connectPromise)

      expect(mockWebSocket.close).toHaveBeenCalled()
    })

    it('should do nothing if websocket is not initialized', () => {
      const client = makeClient()
      expect(() => client.close()).not.toThrow()
    })
  })

  describe('heartbeat', () => {
    it('terminates after two missed pongs and reconnects through the normal loop', async () => {
      vi.useFakeTimers()
      const client = makeClient()
      const listener = {onConnected: vi.fn(), onDisconnected: vi.fn()}
      client.setBackendConnectionListener(listener)
      const loop = client.connect()
      await flushPromises()
      await mockWebSocket.onopen!()
      const socket = mockWebSocket
      await vi.advanceTimersByTimeAsync(29_999)
      expect(socket.ping).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(socket.ping).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(39_999)
      expect(socket.ping).toHaveBeenCalledTimes(2)
      expect(socket.terminate).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(socket.terminate).toHaveBeenCalledOnce()
      expect(listener.onDisconnected).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1000)
      expect(mockWebSocket).not.toBe(socket)
      await mockWebSocket.onopen!()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(mockWebSocket.ping).toHaveBeenCalledOnce()
      expect(socket.ping).toHaveBeenCalledTimes(2)
      await stopClient(client, loop)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('resets consecutive misses only for a timely matching pong', async () => {
      vi.useFakeTimers()
      const client = makeClient()
      const loop = client.connect()
      await flushPromises()
      await mockWebSocket.onopen!()
      const socket = mockWebSocket
      expect(socket.on).toHaveBeenCalledWith('pong', expect.any(Function))
      const pong = socket.on.mock.calls[0]![1]
      await vi.advanceTimersByTimeAsync(60_000)
      pong(Buffer.from(socket.ping.mock.calls[1]![0]))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(socket.terminate).not.toHaveBeenCalled()
      pong(Buffer.from(socket.ping.mock.calls[2]![0]))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(socket.terminate).toHaveBeenCalledOnce()
      expect(socket.off).toHaveBeenCalledWith('pong', pong)
      client.close()
      await loop
    })
  })

  describe('reconnection', () => {
    it('masks access tokens while preserving the rest of the connection error', async () => {
      vi.mocked(WebSocket).mockImplementationOnce(function () {
        throw new Error('Failed wss://wire.com/await?access_token=abc%2F123&client=42&access_token=secret')
      })
      const client = makeClient()
      const loop = client.connect()
      await flushPromises()
      client.close()
      await loop
      expect(console.error).toHaveBeenCalledWith(
        '[ERROR] [WebSocketClient] Connection error: Failed wss://wire.com/await?access_token=****&client=42&access_token=****'
      )
    })

    it('should reconnect after an unexpected close', async () => {
      vi.useFakeTimers()

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()

      const firstSocket = mockWebSocket

      // Server closes the connection unexpectedly (no client.close())
      mockWebSocket.onclose!()

      // Not reconnected yet — waiting for backoff delay
      expect(mockWebSocket).toBe(firstSocket)

      // Advance past the 1s initial backoff
      await vi.advanceTimersByTimeAsync(1100)
      await flushPromises()

      // A new socket should have been created
      expect(mockWebSocket).not.toBe(firstSocket)
      for (const attempt of [1, 2]) {
        expect(WebSocket).toHaveBeenNthCalledWith(attempt, expect.any(String), {
          handshakeTimeout: 30_000,
          headers: {'User-Agent': 'MyApp/1.0'}
        })
      }

      await stopClient(client, connectPromise)
    })

    it('should not reconnect after intentional close', async () => {
      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()

      const socketBeforeClose = mockWebSocket
      await stopClient(client, connectPromise)

      // No new socket was created
      expect(mockWebSocket).toBe(socketBeforeClose)
    })

    it('should reset backoff delay after a successful reconnect', async () => {
      vi.useFakeTimers()

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()

      // First unexpected close
      mockWebSocket.onclose!()
      await vi.advanceTimersByTimeAsync(1100)
      await flushPromises()

      // Second socket opens successfully — resets reconnect counter
      await mockWebSocket.onopen!()

      const secondSocket = mockWebSocket

      // Second unexpected close — delay should be back to 1s, not 2s
      mockWebSocket.onclose!()
      await vi.advanceTimersByTimeAsync(1100)
      await flushPromises()

      // Third socket created within 1s window confirms backoff was reset
      expect(mockWebSocket).not.toBe(secondSocket)

      await stopClient(client, connectPromise)
    })

    it('should stop reconnecting after max attempts and resolve the connect promise', async () => {
      vi.useFakeTimers()

      const client = makeClient()
      const connectPromise = client.connect()
      await flushPromises()

      const listener = {onConnected: vi.fn(), onDisconnected: vi.fn()}
      client.setBackendConnectionListener(listener)
      // Initial connection fails immediately (no onopen)
      mockWebSocket.onclose!()

      for (const seconds of [1, 2, 4, 8, 16, 32, 64, 128, 256, 512]) {
        expect(listener.onDisconnected).not.toHaveBeenCalled()
        const previous = mockWebSocket
        await vi.advanceTimersByTimeAsync(seconds * 1000 - 1)
        expect(mockWebSocket).toBe(previous)
        await vi.advanceTimersByTimeAsync(1)
        expect(mockWebSocket).not.toBe(previous)
        mockWebSocket.onclose!()
      }

      await expect(connectPromise).resolves.toBeUndefined()
      expect(listener.onDisconnected).toHaveBeenCalledOnce()
      expect(mockWebSocket.close).toHaveBeenCalledBefore(listener.onDisconnected)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('stops listening before the final disconnect callback and allows an immediate restart', async () => {
      vi.useFakeTimers()
      const client = makeClient()
      const replenisher = {start: vi.fn(), stop: vi.fn()}
      const sdk = Object.assign(Object.create(WireAppSdk.prototype), {
        webSocketClient: client,
        keyPackageReplenisher: replenisher,
        conversationService: {establishOrRejoinConversations: vi.fn()},
        logger: {info: vi.fn(), error: vi.fn()}
      }) as WireAppSdk
      const onDisconnected = vi
        .fn()
        .mockImplementationOnce(() => {})
        .mockImplementationOnce(() => sdk.startListening())
      sdk.setBackendConnectionListener({onConnected: vi.fn(), onDisconnected})
      await sdk.startListening()
      await mockWebSocket.onopen!()
      const first = mockWebSocket
      first.onclose!()
      expect(onDisconnected).toHaveBeenCalledOnce()
      expect(replenisher.stop).not.toHaveBeenCalled()

      vi.mocked(mockHttpClient.refreshAccessToken).mockRejectedValue(new Error('offline'))
      await vi.advanceTimersByTimeAsync(1_023_000)
      expect(onDisconnected).toHaveBeenCalledTimes(2)
      expect(replenisher.stop).toHaveBeenCalledOnce()
      expect(replenisher.stop.mock.invocationCallOrder[0]).toBeLessThan(onDisconnected.mock.invocationCallOrder[1]!)
      expect(first.close.mock.invocationCallOrder[0]).toBeLessThan(onDisconnected.mock.invocationCallOrder[1]!)
      expect(replenisher.start).toHaveBeenCalledTimes(2)
      sdk.stopListening()
      expect(vi.getTimerCount()).toBe(0)
      expect(onDisconnected).toHaveBeenCalledTimes(2)
    })

    it('should stop cleanly when close() is called during backoff delay', async () => {
      vi.useFakeTimers()

      const client = makeClient()
      const connectPromise = client.connect()
      await flushPromises()
      await mockWebSocket.onopen!()

      // Unexpected close — backoff delay of 1s starts
      mockWebSocket.onclose!()

      await vi.advanceTimersByTimeAsync(500)
      // close() is called before the delay expires
      const socketDuringDelay = mockWebSocket
      client.close()

      expect(vi.getTimerCount()).toBe(0)

      expect(mockWebSocket).toBe(socketDuringDelay) // no new socket created
      await expect(connectPromise).resolves.toBeUndefined()
    })

    it('should not open multiple sockets from a single onerror + onclose sequence', async () => {
      vi.useFakeTimers()

      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()

      // onerror is always followed by onclose in the WebSocket protocol
      mockWebSocket.onerror!(
        Object.assign(new Event('error'), {message: 'Failed wss://wire.com/await?client=42&access_token=secret'})
      )
      expect(console.error).toHaveBeenCalledWith(
        '[ERROR] [WebSocketClient] WebSocket error: Failed wss://wire.com/await?client=42&access_token=****'
      )
      mockWebSocket.onclose!()

      // Advance past backoff
      await vi.advanceTimersByTimeAsync(1100)
      await flushPromises()

      // Only one reconnect should have occurred (settled flag prevents double trigger)
      const {WebSocket: MockWS} = await import('ws')
      expect(vi.mocked(MockWS as any)).toHaveBeenCalledTimes(2) // initial + one reconnect

      await stopClient(client, connectPromise)
    })
  })

  describe('BackendConnectionListener', () => {
    it('should call onConnected when websocket opens', async () => {
      const listener = {onConnected: vi.fn(), onDisconnected: vi.fn()}

      const client = makeClient()
      client.setBackendConnectionListener(listener)
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await stopClient(client, connectPromise)

      expect(listener.onConnected).toHaveBeenCalledTimes(1)
    })

    it('should call onDisconnected when websocket closes after being connected', async () => {
      const listener = {onConnected: vi.fn(), onDisconnected: vi.fn()}

      const client = makeClient()
      client.setBackendConnectionListener(listener)
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await stopClient(client, connectPromise)

      expect(listener.onDisconnected).toHaveBeenCalledTimes(1)
    })

    it('should not call onDisconnected if connection was never established', async () => {
      const listener = {onConnected: vi.fn(), onDisconnected: vi.fn()}

      const client = makeClient()
      client.setBackendConnectionListener(listener)
      const connectPromise = client.connect()

      await flushPromises()
      // Close without opening — simulates a failed initial connect
      mockWebSocket.onclose!()
      await stopClient(client, connectPromise)

      expect(listener.onConnected).not.toHaveBeenCalled()
      expect(listener.onDisconnected).not.toHaveBeenCalled()
    })

    it('should call onDisconnected only once on onerror followed by onclose', async () => {
      const listener = {onConnected: vi.fn(), onDisconnected: vi.fn()}

      const client = makeClient()
      client.setBackendConnectionListener(listener)
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()

      // Standard WebSocket protocol: onerror is always followed by onclose
      mockWebSocket.onerror!(new Event('error'))
      mockWebSocket.onclose!()

      await stopClient(client, connectPromise)

      expect(listener.onDisconnected).toHaveBeenCalledTimes(1)
    })

    it('should call onConnected and onDisconnected on each reconnect cycle', async () => {
      vi.useFakeTimers()

      const listener = {onConnected: vi.fn(), onDisconnected: vi.fn()}

      const client = makeClient()
      client.setBackendConnectionListener(listener)
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()

      // First unexpected disconnect
      mockWebSocket.onclose!()
      await vi.advanceTimersByTimeAsync(1100)
      await flushPromises()

      // Second connection opens
      await mockWebSocket.onopen!()

      await stopClient(client, connectPromise)

      expect(listener.onConnected).toHaveBeenCalledTimes(2)
      expect(listener.onDisconnected).toHaveBeenCalledTimes(2)
    })

    it('should not call listener methods if no listener is set', async () => {
      // Verifies the optional chaining on backendConnectionListener doesn't throw
      const client = makeClient()
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()
      await stopClient(client, connectPromise)
      // No assertion needed. Just confirming no error is thrown
    })

    it('should continue connection loop and settle even if onDisconnected throws', async () => {
      vi.useFakeTimers()

      const throwingListener = {
        onConnected: vi.fn(),
        onDisconnected: vi.fn().mockImplementation(() => {
          throw new Error('User onDisconnected error')
        })
      }

      const client = makeClient()
      client.setBackendConnectionListener(throwingListener)
      const connectPromise = client.connect()

      await flushPromises()
      await mockWebSocket.onopen!()

      // Disconnect triggers onDisconnected which throws internally
      mockWebSocket.onclose!()

      // Ensure backoff timer still advances and reconnects without hanging
      await vi.advanceTimersByTimeAsync(1100)
      await flushPromises()

      // Open second socket to confirm connect loop did not break
      await mockWebSocket.onopen!()

      await stopClient(client, connectPromise)

      expect(throwingListener.onDisconnected).toHaveBeenCalled()
    })

    it('should continue notification sync even if onConnected throws', async () => {
      const throwingListener = {
        onConnected: vi.fn().mockImplementation(() => {
          throw new Error('User onConnected error')
        }),
        onDisconnected: vi.fn()
      }

      const client = makeClient()
      client.setBackendConnectionListener(throwingListener)
      const connectPromise = client.connect()

      await flushPromises()

      // onopen calls onConnected (which throws), but should proceed with sync
      await mockWebSocket.onopen!()

      expect(mockNotificationsService.getPaginatedNotifications).toHaveBeenCalled()

      await stopClient(client, connectPromise)
    })
  })
})
