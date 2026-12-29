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

import {CoreCryptoError, MlsError} from '@wireapp/core-crypto/native'
import {singleton} from 'tsyringe'
import {CoreCryptoService} from '../core/CoreCryptoService.js'
import {ConversationRepository} from '../db/ConversationRepository.js'
import {QualifiedId} from '../model/QualifiedId.js'
import {LoggerFactory} from '../utils/logger/LoggerFactory.js'

interface CommitTimer {
  conversationId: QualifiedId
  firingDate: Date
  /** Undefined while the scheduler is stopped, or once the timer has fired */
  timeout?: ReturnType<typeof setTimeout> | undefined
  committing: boolean
  /** Set when a proposal is received while committing, as the running commit may miss it */
  nextFiringDate?: Date
}

/**
 * Commits pending MLS proposals of a conversation at a scheduled time.
 *
 * Every member of an MLS group may commit pending proposals. To avoid all of them committing at once, CoreCrypto
 * returns a per-client delay when decrypting a proposal. The commit is scheduled at the event time plus that delay.
 *
 * Timers only run between {@link start} and {@link stop}. The scheduler is started once missed events are synced, so
 * commits are built on the latest epoch. While stopped, {@link scheduleCommit} only keeps the timer, and {@link start}
 * launches it. Timers whose time has already passed fire immediately.
 *
 * Timers are kept in memory only. If the app stops before a timer fires, the proposals are committed before the next
 * message is sent in the conversation, or by another member.
 */
@singleton()
export class PendingProposalScheduler {
  private logger = LoggerFactory.getLogger(this.constructor.name)
  private timers = new Map<string, CommitTimer>()
  private running = false

  constructor(
    private conversationRepository: ConversationRepository,
    private coreCryptoService: CoreCryptoService
  ) {}

  start(): void {
    this.running = true
    for (const timer of this.timers.values()) this.launch(timer)
  }

  /**
   * Pauses timers that have not fired yet, they are launched again on {@link start}.
   * A commit already in progress is completed.
   */
  stop(): void {
    this.running = false
    for (const timer of this.timers.values()) {
      clearTimeout(timer.timeout)
      timer.timeout = undefined
    }
  }

  /**
   * Schedules a commit of the pending proposals of the conversation.
   * If a commit is already scheduled for the conversation, the earliest one is kept.
   */
  scheduleCommit(conversationId: QualifiedId, firingDate: Date): void {
    this.logger.debug(
      `Scheduling commit of pending proposals. conversationId: ${conversationId}, at: ${firingDate.toISOString()}`
    )

    const current = this.timers.get(QualifiedId.toKey(conversationId))
    if (current?.committing) {
      if (!current.nextFiringDate || firingDate < current.nextFiringDate) current.nextFiringDate = firingDate
      return
    }
    if (current && current.firingDate <= firingDate) return

    clearTimeout(current?.timeout)
    const timer: CommitTimer = {conversationId, firingDate, committing: false}
    this.timers.set(QualifiedId.toKey(conversationId), timer)
    this.launch(timer)
  }

  private launch(timer: CommitTimer): void {
    if (!this.running || timer.committing || timer.timeout) return

    const delay = Math.max(0, timer.firingDate.getTime() - Date.now())
    timer.timeout = setTimeout(() => void this.fire(timer), delay)
  }

  private async fire(timer: CommitTimer): Promise<void> {
    timer.timeout = undefined
    timer.committing = true

    await this.commitPendingProposals(timer.conversationId)

    this.timers.delete(QualifiedId.toKey(timer.conversationId))
    if (timer.nextFiringDate) this.scheduleCommit(timer.conversationId, timer.nextFiringDate)
  }

  /**
   * Failures are not retried, the proposals are committed before the next message is sent in the conversation,
   * by the next scheduled commit, or by another member.
   */
  private async commitPendingProposals(conversationId: QualifiedId): Promise<void> {
    try {
      const conversation = this.conversationRepository.findByIdAndDomain(conversationId.id, conversationId.domain)
      if (!conversation || !(await this.coreCryptoService.conversationExists(conversation.mlsGroupId))) return

      await this.coreCryptoService.commitPendingProposals(conversation.mlsGroupId)
    } catch (exception) {
      if (CoreCryptoError.Mls.instanceOf(exception) && MlsError.StaleProposal.instanceOf(exception.inner.mlsError)) {
        this.logger.debug(`Pending proposals were already committed. conversationId: ${conversationId}`)
      } else {
        this.logger.error(`Failed to commit pending proposals. conversationId: ${conversationId}`, exception)
      }
    }
  }
}
