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
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import type {CoreCryptoService} from '../../src/core/CoreCryptoService.js'
import type {ConversationRepository} from '../../src/db/ConversationRepository.js'
import {QualifiedId} from '../../src/model/QualifiedId.js'
import {PendingProposalScheduler} from '../../src/service/PendingProposalScheduler.js'

const loggerMock = vi.hoisted(() => ({debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}))

vi.mock('../../src/utils/logger/LoggerFactory.js', () => ({
  LoggerFactory: {getLogger: vi.fn(() => loggerMock)}
}))

const FIRING_MS = 30_000
const LATER_MS = 60_000
const mlsGroupId = 'mls-group-id'

// A new instance each time, as every event creates its own
const conversationId = () => new QualifiedId('conversation-id', 'wire.test')
const inMs = (ms: number) => new Date(Date.now() + ms)

describe('PendingProposalScheduler', () => {
  let commit: ReturnType<typeof vi.fn<(mlsGroupId: string) => Promise<void>>>
  let conversationExists: ReturnType<typeof vi.fn>
  let findByIdAndDomain: ReturnType<typeof vi.fn>
  let scheduler: PendingProposalScheduler

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    commit = vi.fn<(mlsGroupId: string) => Promise<void>>().mockResolvedValue(undefined)
    conversationExists = vi.fn().mockResolvedValue(true)
    findByIdAndDomain = vi.fn().mockReturnValue({mlsGroupId})
    scheduler = new PendingProposalScheduler(
      {findByIdAndDomain} as unknown as ConversationRepository,
      {commitPendingProposals: commit, conversationExists} as unknown as CoreCryptoService
    )
    scheduler.start()
  })

  afterEach(() => {
    scheduler.stop()
    vi.useRealTimers()
  })

  it('should commit once when the timer fires', async () => {
    scheduler.scheduleCommit(conversationId(), inMs(FIRING_MS))

    await vi.advanceTimersByTimeAsync(FIRING_MS - 1)
    expect(commit).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await vi.runAllTimersAsync()
    expect(commit).toHaveBeenCalledExactlyOnceWith(mlsGroupId)
  })

  it.each([
    ['keep the timer when scheduling a later date', FIRING_MS, LATER_MS],
    ['replace the timer when scheduling an earlier date', LATER_MS, FIRING_MS]
  ])('should %s', async (_, first, second) => {
    scheduler.scheduleCommit(conversationId(), inMs(first))
    scheduler.scheduleCommit(conversationId(), inMs(second))

    await vi.advanceTimersByTimeAsync(FIRING_MS)
    expect(commit).toHaveBeenCalledOnce()
    await vi.runAllTimersAsync()
    expect(commit).toHaveBeenCalledOnce()
  })

  it('should keep separate timers per conversation', async () => {
    scheduler.scheduleCommit(conversationId(), inMs(FIRING_MS))
    scheduler.scheduleCommit(new QualifiedId('other-id', 'wire.test'), inMs(LATER_MS))

    await vi.runAllTimersAsync()

    expect(findByIdAndDomain.mock.calls).toEqual([
      ['conversation-id', 'wire.test'],
      ['other-id', 'wire.test']
    ])
    expect(commit).toHaveBeenCalledTimes(2)
  })

  it('should commit again, at the earliest date, for proposals received during a commit', async () => {
    let finishCommit!: () => void
    commit.mockReturnValueOnce(new Promise<void>((resolve) => (finishCommit = resolve)))

    scheduler.scheduleCommit(conversationId(), inMs(0))
    await vi.advanceTimersByTimeAsync(0)
    scheduler.scheduleCommit(conversationId(), inMs(LATER_MS))
    scheduler.scheduleCommit(conversationId(), inMs(FIRING_MS))
    finishCommit()
    await vi.advanceTimersByTimeAsync(FIRING_MS - 1)
    expect(commit).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(1)
    expect(commit).toHaveBeenCalledTimes(2)
    await vi.runAllTimersAsync()
    expect(commit).toHaveBeenCalledTimes(2)
  })

  it('should not commit twice when restarted during a commit', async () => {
    let finishCommit!: () => void
    commit.mockReturnValueOnce(new Promise<void>((resolve) => (finishCommit = resolve)))

    scheduler.scheduleCommit(conversationId(), inMs(0))
    await vi.advanceTimersByTimeAsync(0)
    scheduler.stop()
    scheduler.start()
    finishCommit()
    await vi.runAllTimersAsync()

    expect(commit).toHaveBeenCalledOnce()
  })

  it('should keep timers scheduled while stopped and fire overdue ones on start', async () => {
    scheduler.stop()
    scheduler.scheduleCommit(conversationId(), inMs(0))
    await vi.advanceTimersByTimeAsync(FIRING_MS)
    expect(commit).not.toHaveBeenCalled()

    scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(commit).toHaveBeenCalledOnce()
  })

  it('should pause timers on stop and resume them once on start', async () => {
    scheduler.scheduleCommit(conversationId(), inMs(FIRING_MS))
    scheduler.stop()
    await vi.advanceTimersByTimeAsync(FIRING_MS)
    expect(commit).not.toHaveBeenCalled()

    scheduler.start()
    scheduler.start()
    await vi.runAllTimersAsync()
    expect(commit).toHaveBeenCalledOnce()
  })

  it('should log a failed commit without retrying it, and still commit later proposals', async () => {
    commit.mockRejectedValueOnce(new Error('network down'))

    scheduler.scheduleCommit(conversationId(), inMs(0))
    await vi.runAllTimersAsync()
    expect(commit).toHaveBeenCalledOnce()
    expect(loggerMock.error).toHaveBeenCalledOnce()

    scheduler.scheduleCommit(conversationId(), inMs(FIRING_MS))
    await vi.runAllTimersAsync()
    expect(commit).toHaveBeenCalledTimes(2)
  })

  it('should not report stale proposals as an error', async () => {
    commit.mockRejectedValueOnce(new CoreCryptoError.Mls({mlsError: new MlsError.StaleProposal()}))

    scheduler.scheduleCommit(conversationId(), inMs(0))
    await vi.runAllTimersAsync()

    expect(commit).toHaveBeenCalledOnce()
    expect(loggerMock.error).not.toHaveBeenCalled()
  })

  it('should not commit when the conversation is no longer stored', async () => {
    findByIdAndDomain.mockReturnValue(null)

    scheduler.scheduleCommit(conversationId(), inMs(0))
    await vi.runAllTimersAsync()

    expect(commit).not.toHaveBeenCalled()
  })

  it('should not commit when the MLS group no longer exists', async () => {
    conversationExists.mockResolvedValue(false)

    scheduler.scheduleCommit(conversationId(), inMs(0))
    await vi.runAllTimersAsync()

    expect(commit).not.toHaveBeenCalled()
  })
})
