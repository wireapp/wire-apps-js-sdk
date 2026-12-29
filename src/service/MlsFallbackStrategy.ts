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

import {singleton} from 'tsyringe'
import {LoggerFactory} from '../utils/logger/LoggerFactory.js'
import type {QualifiedId} from '../model/QualifiedId.js'
import {CoreCryptoService} from '../core/CoreCryptoService.js'
import {ConversationService} from '../api/ConversationService.js'

interface ScheduledVerification {
  mlsGroupId: string
  conversationId: QualifiedId
  /** Epoch of the conversation when a message was buffered */
  epoch: bigint
  /** Undefined while paused */
  timeout?: ReturnType<typeof setTimeout> | undefined
}

/** How long a commit may arrive after the messages that depend on it */
export const MISSING_COMMIT_TIMEOUT_MS = 10_000

@singleton()
export class MlsFallbackStrategy {
  private logger = LoggerFactory.getLogger(this.constructor.name)

  private scheduledVerifications = new Map<string, ScheduledVerification>()
  private running = false

  constructor(
    private coreCryptoService: CoreCryptoService,
    private conversationService: ConversationService
  ) {}

  /** Starts the scheduled verifications. Called once missed events are synced, as they may contain the commit. */
  startScheduledVerifications(): void {
    this.running = true
    for (const verification of this.scheduledVerifications.values()) this.launch(verification)
  }

  /** Pauses the scheduled verifications, they wait the full time again once started. */
  stopScheduledVerifications(): void {
    this.running = false
    for (const verification of this.scheduledVerifications.values()) {
      clearTimeout(verification.timeout)
      verification.timeout = undefined
    }
  }

  /**
   * Verifies the conversation later, when CoreCrypto buffered a message because the commit it depends on is missing.
   *
   * The commit may only be late. Joining the conversation again would discard the buffered messages, so it only
   * happens when the commit did not arrive in {@link MISSING_COMMIT_TIMEOUT_MS}.
   */
  async scheduleVerification(mlsGroupId: string, conversationId: QualifiedId): Promise<void> {
    const epoch = await this.coreCryptoService.conversationEpoch(mlsGroupId)

    const current = this.scheduledVerifications.get(mlsGroupId)
    if (current?.epoch === epoch) return

    clearTimeout(current?.timeout)
    const verification: ScheduledVerification = {mlsGroupId, conversationId, epoch}
    this.scheduledVerifications.set(mlsGroupId, verification)
    this.launch(verification)
  }

  private launch(verification: ScheduledVerification): void {
    if (!this.running || verification.timeout) return
    verification.timeout = setTimeout(() => void this.runVerification(verification), MISSING_COMMIT_TIMEOUT_MS)
  }

  private async runVerification({mlsGroupId, conversationId, epoch}: ScheduledVerification): Promise<void> {
    this.scheduledVerifications.delete(mlsGroupId)
    try {
      if (!(await this.coreCryptoService.conversationExists(mlsGroupId))) return
      if ((await this.coreCryptoService.conversationEpoch(mlsGroupId)) !== epoch) return

      this.logger.warn(`The commit of a buffered message did not arrive. conversationId: ${conversationId}`)
      await this.verifyConversationOutOfSync(mlsGroupId, conversationId)
    } catch (exception) {
      this.logger.error(`Failed to verify the conversation. conversationId: ${conversationId}`, exception)
    }
  }

  async verifyConversationOutOfSync(mlsGroupId: string, conversationId: QualifiedId) {
    const conversationExists = await this.coreCryptoService.conversationExists(mlsGroupId)
    const remoteConversationEpoch = await this.conversationService.fetchEpoch(conversationId)
    // CoreCrypto throws when asked for the epoch of a conversation it does not have
    const localConversationEpoch = conversationExists
      ? await this.coreCryptoService.conversationEpoch(mlsGroupId)
      : undefined
    const isEpochBehind =
      remoteConversationEpoch != null &&
      localConversationEpoch !== undefined &&
      localConversationEpoch < BigInt(remoteConversationEpoch)

    this.logger.info(
      `Verifying Fallback Strategy for conversationId: ${conversationId}, ` +
        `exists: ${conversationExists} ` +
        `epoch: local[${localConversationEpoch}] < remote[${remoteConversationEpoch}]`
    )

    if (!conversationExists || isEpochBehind) {
      const groupInfoBytes = await this.conversationService.getConversationGroupInfo(conversationId)
      await this.coreCryptoService.joinMlsConversation(groupInfoBytes)
    }
  }
}
