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

/**
 * Listener interface for receiving notifications about backend connection state changes.
 *
 * Implement this interface and pass it to {@link WireAppSdk.setBackendConnectionListener}
 * to receive callbacks when the connection to the Wire backend is established or lost.
 *
 * @example
 * ```ts
 * const listener: BackendConnectionListener = {
 *   onConnected: () => console.log('Connected to Wire backend'),
 *   onDisconnected: () => console.log('Disconnected from Wire backend'),
 * }
 * wireAppSdk.setBackendConnectionListener(listener)
 * ```
 */
export interface BackendConnectionListener {
  /**
   * Called when the SDK successfully establishes a connection to the Wire backend
   * (i.e. the WebSocket has opened), before missed notifications are synced.
   */
  onConnected(): void

  /**
   * Called when an established connection closes. The SDK retries unexpected disconnects.
   * If all retries fail, this fires again after listening has stopped, even if the
   * initial connection never opened. At that point startListening() can be called again.
   * Individual failed connection attempts do not trigger this callback.
   */
  onDisconnected(): void
}
