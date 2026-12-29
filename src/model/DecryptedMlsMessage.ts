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

import type {QualifiedId} from './QualifiedId.js'

export interface DecryptedMlsApplicationMessage {
  plaintext: Uint8Array
  sender: QualifiedId
}

/** One or more proposals were received, and this client should commit them after the delay. */
export interface DecryptedMlsProposal {
  /** Seconds to wait before committing, computed by CoreCrypto so that members do not all commit at once. */
  commitDelaySeconds: number
}

export type DecryptedMlsMessage = DecryptedMlsApplicationMessage | DecryptedMlsProposal
