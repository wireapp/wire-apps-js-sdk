/*
 * Wire
 * Copyright (C) 2025 Wire Swiss GmbH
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
import {HttpClient} from './HttpClient.js'
import {WIRE_API_HOST, WIRE_USER_AGENT} from '../utils/DependencyInjectionTokens.js'
import {WebSocket} from 'ws'
import {EventRouter} from './event/EventRouter.js'
import {inject, singleton} from 'tsyringe'
import {LoggerFactory} from '../utils/logger/LoggerFactory.js'
import type {EventResponse} from '../api/response/EventResponse.js'
import {apiDateReviver} from '../utils/ApiDateReviver.js'
import {NotificationsService} from '../service/NotificationsService.js'
import {AppProperties} from '../service/AppProperties.js'
import {MlsFallbackStrategy} from '../service/MlsFallbackStrategy.js'
import {PendingProposalScheduler} from '../service/PendingProposalScheduler.js'
import type {BackendConnectionListener} from './BackendConnectionListener.js'

/**
 * Handles the WebSocket connection to the backend.
 *
 * Receives binary events and routes them to the appropriate handlers.
 * Automatically reconnects with exponential backoff on unexpected disconnection.
 */
@singleton()
export class WebSocketClient {
  private logger = LoggerFactory.getLogger(this.constructor.name)
  private webSocket?: WebSocket | undefined
  private processedEventIds = new Set<string>()
  private _connecting = false
  private _stopRequested = false
  private _reconnectAttempts = 0
  private backendConnectionListener?: BackendConnectionListener

  private static readonly MAX_RECONNECT_ATTEMPTS = 10
  private static readonly BASE_RECONNECT_DELAY_MS = 1_000
  private static readonly HANDSHAKE_TIMEOUT_MS = 30_000
  private static readonly PING_INTERVAL_MS = 30_000
  private static readonly PONG_TIMEOUT_MS = 10_000
  private static readonly MAX_MISSED_PONGS = 2

  private cancelBackoff: (() => void) | undefined
  private stopHeartbeat: (() => void) | undefined

  constructor(
    @inject(WIRE_API_HOST) private wireApiHost: string,
    private httpClient: HttpClient,
    private notificationsService: NotificationsService,
    private appProperties: AppProperties,
    private eventRouter: EventRouter,
    private pendingProposalScheduler: PendingProposalScheduler,
    private mlsFallbackStrategy: MlsFallbackStrategy,
    @inject(WIRE_USER_AGENT) private userAgent: string
  ) {}

  setBackendConnectionListener(listener: BackendConnectionListener): void {
    this.backendConnectionListener = listener
  }

  async connect(stopListening: () => void = () => this.close()): Promise<void> {
    if (this._connecting) {
      this.logger.warn('connect() called while already connecting — ignoring')
      return
    }

    this._connecting = true
    this._stopRequested = false
    this._reconnectAttempts = 0

    try {
      while (!this._stopRequested) {
        try {
          await this.httpClient.refreshAccessToken()
          if (this._stopRequested) break
          this.logger.info('Connecting')
          await this.connectWebSocket(this.buildUrl())
        } catch (exception) {
          const message = exception instanceof Error ? exception.message : String(exception)
          this.logger.error(`Connection error: ${this.maskAccessToken(message)}`)
        }

        if (this._stopRequested) break

        if (this._reconnectAttempts >= WebSocketClient.MAX_RECONNECT_ATTEMPTS) {
          this.logger.error(
            `WebSocket stopped after ${WebSocketClient.MAX_RECONNECT_ATTEMPTS} failed reconnect attempts`
          )
          break
        }

        const delay = WebSocketClient.BASE_RECONNECT_DELAY_MS * 2 ** this._reconnectAttempts
        this._reconnectAttempts++
        this.logger.info(
          `Reconnecting in ${delay}ms (attempt ${this._reconnectAttempts}/${WebSocketClient.MAX_RECONNECT_ATTEMPTS})`
        )
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay)
          this.cancelBackoff = () => {
            clearTimeout(timer)
            resolve()
          }
        })
        this.cancelBackoff = undefined
      }
    } finally {
      this._connecting = false
    }

    if (!this._stopRequested) {
      // The websocket stopped because all retries were exhausted, not because the SDK requested it to stop.
      stopListening()
      this.notifyListenerOnDisconnected()
    }
    this.logger.warn('WebSocket connection loop ended')
  }

  private maskAccessToken(message: string): string {
    return message.replace(/([?&]access_token=)[^&#\s"']+/gi, '$1****')
  }

  private buildUrl(): string {
    const webSocketBaseUrl = this.wireApiHost.replace(/^https/, 'wss').replace(/-https/, '-ssl')

    const url = new URL(`${webSocketBaseUrl}/await`)
    const storedDeviceId = this.appProperties.getDeviceId()
    if (storedDeviceId) {
      url.searchParams.append('client', storedDeviceId)
    }
    url.searchParams.append('access_token', this.httpClient.getCachedAccessToken())

    return url.toString()
  }

  private startHeartbeat(socket: WebSocket): () => void {
    let sequence = 0
    let missedPongs = 0
    let deadline: ReturnType<typeof setTimeout> | undefined

    const onPong = (data: Buffer) => {
      if (!deadline || data.toString() !== String(sequence)) return
      clearTimeout(deadline)
      deadline = undefined
      missedPongs = 0
    }

    socket.on('pong', onPong)
    const interval = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return
      deadline = setTimeout(() => {
        deadline = undefined
        if (++missedPongs >= WebSocketClient.MAX_MISSED_PONGS) {
          this.logger.warn(`WebSocket missed ${missedPongs} consecutive pongs, terminating connection`)
          socket.terminate()
        }
      }, WebSocketClient.PONG_TIMEOUT_MS)
      socket.ping(String(++sequence))
    }, WebSocketClient.PING_INTERVAL_MS)

    return () => {
      clearInterval(interval)
      clearTimeout(deadline)
      socket.off('pong', onPong)
    }
  }

  private async connectWebSocket(webSocketUrl: string): Promise<void> {
    const options: WebSocket.ClientOptions = {
      handshakeTimeout: WebSocketClient.HANDSHAKE_TIMEOUT_MS,
      headers: {'User-Agent': this.userAgent}
    }
    const secure = webSocketUrl.startsWith('wss:') || webSocketUrl.startsWith('https:')
    const {https_proxy, HTTPS_PROXY, http_proxy, HTTP_PROXY, no_proxy, NO_PROXY} = process.env
    const proxy = secure ? https_proxy || HTTPS_PROXY : http_proxy || HTTP_PROXY

    if (proxy) {
      // Node 22.21+ handles CONNECT and NO_PROXY. Keep unrelated environment values out of the agent.
      const proxyEnv = {[secure ? 'HTTPS_PROXY' : 'HTTP_PROXY']: proxy, NO_PROXY: no_proxy || NO_PROXY}
      const agentOptions = {keepAlive: false, proxyEnv}
      options.agent = secure ? new HttpsAgent(agentOptions) : new HttpAgent(agentOptions)
    }

    const webSocket = new WebSocket(webSocketUrl, options)
    this.webSocket = webSocket

    return new Promise<void>((resolve) => {
      // Ensures onerror followed by onclose (standard WebSocket behaviour) only resolves once
      let settled = false
      const settle = () => {
        if (settled) return
        settled = true
        this.stopMlsTimers()
        this.stopHeartbeat?.()
        this.stopHeartbeat = undefined
        resolve()
      }

      // Triggers backend connection observer's onDisconnected method only if it was connected before and now disconnected
      let hadConnected = false
      let disconnectNotified = false
      const handleDisconnect = () => {
        if (hadConnected && !disconnectNotified) {
          disconnectNotified = true
          this.notifyListenerOnDisconnected()
        }
      }

      const messageBuffer: WebSocket.MessageEvent[] = []
      let isSyncing = true

      const processMessage = async (event: WebSocket.MessageEvent) => {
        if (
          event.data instanceof Blob ||
          event.data instanceof ArrayBuffer ||
          event.data instanceof Uint8Array ||
          Buffer.isBuffer(event.data)
        ) {
          let buffer: Buffer
          if (event.data instanceof Blob) {
            const arrayBuffer = await event.data.arrayBuffer()
            buffer = Buffer.from(arrayBuffer)
          } else if (Buffer.isBuffer(event.data)) {
            buffer = event.data
          } else if (event.data instanceof ArrayBuffer) {
            buffer = Buffer.from(event.data)
          } else {
            buffer = Buffer.from(event.data)
          }

          await this.handleEvent(buffer)
        } else {
          this.logger.error('Unsupported frame type:', typeof event.data)
        }
      }

      webSocket.onopen = async () => {
        this._reconnectAttempts = 0
        this.logger.info('Websocket Connected')

        this.stopHeartbeat = this.startHeartbeat(webSocket)
        hadConnected = true
        this.notifyListenerOnConnected()

        try {
          await this.syncMissedNotifications()
        } catch (error) {
          this.logger.error('Failed to sync missed notifications:', error)
        }

        isSyncing = false

        for (const bufferedMsg of messageBuffer) {
          await processMessage(bufferedMsg)
        }
        this.logger.info('Sync of missed notifications completed')
        messageBuffer.length = 0

        // Commit pending proposals and verify epochs only once caught up, so both use the latest epoch.
        // The connection may have been closed while syncing.
        if (!settled && !this._stopRequested) {
          this.pendingProposalScheduler.start()
          this.mlsFallbackStrategy.startScheduledVerifications()
        }
      }

      webSocket.onmessage = async (event: WebSocket.MessageEvent) => {
        if (isSyncing) {
          messageBuffer.push(event)
        } else {
          await processMessage(event)
        }
      }

      webSocket.onerror = (event) => {
        this.logger.error(`WebSocket error: ${this.maskAccessToken(event.message || event.type)}`)
        handleDisconnect()
        settle()
      }

      webSocket.onclose = () => {
        this.logger.warn('WebSocket Closed')
        handleDisconnect()
        settle()
      }
    })
  }

  private notifyListenerOnConnected(): void {
    try {
      this.backendConnectionListener?.onConnected()
    } catch (error) {
      this.logger.error('BackendConnectionListener.onConnected threw an error:', error)
    }
  }

  private notifyListenerOnDisconnected(): void {
    try {
      this.backendConnectionListener?.onDisconnected()
    } catch (error) {
      this.logger.error('BackendConnectionListener.onDisconnected threw an error:', error)
    }
  }

  private async handleEvent(data: Buffer) {
    try {
      const event = JSON.parse(data.toString('utf-8'), apiDateReviver) as EventResponse

      // Transient events (e.g. team.member-join for apps, typing indicators) are only delivered live and never
      // stored in the notification stream, so they are routed without touching lastNotificationId or dedup state
      if (event.transient) {
        await this.eventRouter.route(event)
        return
      }

      if (!this.processedEventIds.has(event.id)) {
        this.processedEventIds.clear()
        await this.eventRouter.route(event)
        this.appProperties.setLastNotificationId(event.id)

        // TODO: Send back ACK event (To be done when we have Async notifications again)
      }
    } catch (exception) {
      this.logger.error('Error processing event:', exception)
    }
  }

  /**
   * Fetches and syncs missed notifications while the SDK was offline.
   */
  private async syncMissedNotifications() {
    let lastNotificationId = await this.notificationsService.getLastNotificationId()

    let hasMore = true
    while (hasMore) {
      const notificationsResponse = await this.notificationsService.getPaginatedNotifications(lastNotificationId)

      for (const notification of notificationsResponse.notifications) {
        try {
          await this.eventRouter.route(notification)
          this.processedEventIds.add(notification.id)
        } catch (exception) {
          this.logger.error(`Failed to process notification: ${notification.id}`, exception)
        }
      }

      const lastNotification = notificationsResponse.notifications.at(-1)
      if (lastNotification) {
        lastNotificationId = lastNotification.id
        this.appProperties.setLastNotificationId(lastNotificationId)
      }

      hasMore = notificationsResponse.has_more
    }
  }

  private stopMlsTimers(): void {
    this.pendingProposalScheduler.stop()
    this.mlsFallbackStrategy.stopScheduledVerifications()
  }

  close() {
    this._stopRequested = true
    this.stopMlsTimers()
    this.cancelBackoff?.()
    this.stopHeartbeat?.()
    this.stopHeartbeat = undefined
    if (this.webSocket) {
      this.webSocket.close()
      this.webSocket = undefined
    }
  }
}
