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
import {beforeEach, describe, expect, it, vi} from 'vitest'
import type {NewMLSMessageDTO} from '../../../src/model/EventContentDTO.js'
import {ConversationService} from '../../../src/api/ConversationService.js'
import {MlsMessageEventProcessor} from '../../../src/core/event/MlsMessageEventProcessor.js'
import type {WireEventsHandler} from '../../../src/core/WireEventsHandler.js'
import {CoreCryptoService} from '../../../src/core/CoreCryptoService.js'
import {MlsFallbackStrategy} from '../../../src/service/MlsFallbackStrategy.js'
import type {PendingProposalScheduler} from '../../../src/service/PendingProposalScheduler.js'
import {ProtobufDeserializer} from '../../../src/mappers/protobuf/ProtobufDeserializer.js'
import {QualifiedId} from '../../../src/model/QualifiedId.js'

const loggerMock = vi.hoisted(() => ({debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}))

vi.mock('../../../src/api/ConversationService.js')
vi.mock('../../../src/core/CoreCryptoService.js')
vi.mock('../../../src/service/MlsFallbackStrategy.js')
vi.mock('../../../src/mappers/protobuf/ProtobufDeserializer.js')
vi.mock('../../../src/utils/logger/LoggerFactory.js', () => ({
  LoggerFactory: {
    getLogger: vi.fn(() => loggerMock)
  }
}))

const qualifiedConversation = new QualifiedId('conv-123', 'example.com')
const mlsGroupId = 'mls-group-id'
const decryptedPlaintext = new Uint8Array([1, 2, 3])
const decryptedSender = new QualifiedId('decrypted-sender', 'example.com')
const decryptedMessage = {message: {plaintext: decryptedPlaintext, sender: decryptedSender}, bufferedMessages: []}
const qualifiedFrom = {id: 'decrypted-sender', domain: 'example.com'}
const eventDate = new Date()

const makeEvent = (from = qualifiedFrom): NewMLSMessageDTO => ({
  type: 'conversation.mls-message-add',
  time: eventDate,
  data: 'base64encodeddata',
  qualified_conversation: qualifiedConversation,
  qualified_from: from
})

const makeTextMessage = () => ({type: 'text' as const, text: 'hello'}) as any
const makeAssetMessage = () => ({type: 'asset' as const, mimeType: 'image/png', sizeInBytes: 1024}) as any
const makePing = () => ({type: 'ping' as const, id: 'ping-id'}) as any
const makeLocationMessage = () => ({type: 'location' as const, id: 'location-id'}) as any
const makeDeletedMessage = () => ({type: 'deleted' as const, id: 'message-id', messageId: 'deleted-message-id'}) as any
const makeReceipt = () => ({type: 'receipt' as const, id: 'message-id', messageIds: ['delivered-message-id']}) as any
const makeReaction = () =>
  ({type: 'reaction' as const, id: 'reaction-message-id', messageId: 'target-message-id'}) as any
const makeUnknownMessage = () => ({type: 'unknown' as const}) as any

let conversationService: ConversationService
let coreCryptoService: CoreCryptoService
let mlsFallbackStrategy: MlsFallbackStrategy
let pendingProposalScheduler: PendingProposalScheduler
let wireEventsHandler: WireEventsHandler
let processor: MlsMessageEventProcessor

beforeEach(() => {
  vi.clearAllMocks()

  conversationService = {
    getConversationMLSGroupId: vi.fn().mockResolvedValue(mlsGroupId)
  } as any

  coreCryptoService = {
    decryptMlsMessage: vi.fn().mockResolvedValue(decryptedMessage)
  } as any

  mlsFallbackStrategy = {
    verifyConversationOutOfSync: vi.fn().mockResolvedValue(undefined),
    scheduleVerification: vi.fn().mockResolvedValue(undefined)
  } as any

  pendingProposalScheduler = {scheduleCommit: vi.fn()} as any

  wireEventsHandler = {
    onTextMessageReceived: vi.fn().mockResolvedValue(undefined),
    onAssetMessageReceived: vi.fn().mockResolvedValue(undefined),
    onPingReceived: vi.fn().mockResolvedValue(undefined),
    onLocationMessageReceived: vi.fn().mockResolvedValue(undefined),
    onMessageDeleted: vi.fn().mockResolvedValue(undefined),
    onMessageDelivered: vi.fn().mockResolvedValue(undefined),
    onMessageReactionReceived: vi.fn().mockResolvedValue(undefined)
  } as any

  processor = new MlsMessageEventProcessor(
    coreCryptoService,
    conversationService,
    mlsFallbackStrategy,
    pendingProposalScheduler,
    wireEventsHandler
  )
})

describe('MlsMessageEventProcessor', () => {
  describe('process', () => {
    it('should fetch the MLS group id using the qualified conversation', async () => {
      vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(makeTextMessage())

      await processor.process(makeEvent())

      expect(conversationService.getConversationMLSGroupId).toHaveBeenCalledTimes(1)
      expect(conversationService.getConversationMLSGroupId).toHaveBeenCalledWith(qualifiedConversation)
    })

    it('should decrypt the MLS message using the group id and event data', async () => {
      vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(makeTextMessage())
      const event = makeEvent()

      await processor.process(event)

      expect(coreCryptoService.decryptMlsMessage).toHaveBeenCalledTimes(1)
      expect(coreCryptoService.decryptMlsMessage).toHaveBeenCalledWith(mlsGroupId, event.data)
    })

    it('should return early without forwarding if there is no message to deliver', async () => {
      vi.mocked(coreCryptoService.decryptMlsMessage).mockResolvedValue({bufferedMessages: []})

      await processor.process(makeEvent())

      expect(ProtobufDeserializer.toWireMessage).not.toHaveBeenCalled()
      expect(wireEventsHandler.onTextMessageReceived).not.toHaveBeenCalled()
      expect(wireEventsHandler.onAssetMessageReceived).not.toHaveBeenCalled()
      expect(pendingProposalScheduler.scheduleCommit).not.toHaveBeenCalled()
    })

    it('should schedule a commit at the event time plus the delay when a proposal is received', async () => {
      vi.mocked(coreCryptoService.decryptMlsMessage).mockResolvedValue({bufferedMessages: [], commitDelaySeconds: 15})

      await processor.process(makeEvent())

      expect(pendingProposalScheduler.scheduleCommit).toHaveBeenCalledExactlyOnceWith(
        qualifiedConversation,
        new Date(eventDate.getTime() + 15_000)
      )
      expect(ProtobufDeserializer.toWireMessage).not.toHaveBeenCalled()
    })

    it('should forward every buffered message in order and schedule the commit, even if one of them fails', async () => {
      const bob = new QualifiedId('bob', 'wire.com')
      const bufferedMessages = [
        {plaintext: new Uint8Array([1]), sender: decryptedSender},
        {plaintext: new Uint8Array([2]), sender: bob}
      ]
      const textMessage = makeTextMessage()
      vi.mocked(coreCryptoService.decryptMlsMessage).mockResolvedValue({bufferedMessages, commitDelaySeconds: 15})
      vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(textMessage)
      vi.mocked(wireEventsHandler.onTextMessageReceived).mockRejectedValueOnce(new Error('handler failed'))

      await processor.process(makeEvent())

      expect(vi.mocked(ProtobufDeserializer.toWireMessage).mock.calls).toEqual([
        [bufferedMessages[0]!.plaintext, qualifiedConversation, decryptedSender, eventDate],
        [bufferedMessages[1]!.plaintext, qualifiedConversation, bob, eventDate]
      ])
      expect(wireEventsHandler.onTextMessageReceived).toHaveBeenCalledTimes(2)
      expect(pendingProposalScheduler.scheduleCommit).toHaveBeenCalledOnce()
    })

    it('should forward buffered messages when there is nothing to commit', async () => {
      const textMessage = makeTextMessage()
      vi.mocked(coreCryptoService.decryptMlsMessage).mockResolvedValue({bufferedMessages: [decryptedMessage.message]})
      vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(textMessage)

      await processor.process(makeEvent())

      expect(wireEventsHandler.onTextMessageReceived).toHaveBeenCalledExactlyOnceWith(textMessage)
      expect(pendingProposalScheduler.scheduleCommit).not.toHaveBeenCalled()
    })

    describe('forwardMessage', () => {
      it('should call onTextMessageReceived for text messages', async () => {
        const textMessage = makeTextMessage()
        vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(textMessage)

        await processor.process(makeEvent())

        expect(wireEventsHandler.onTextMessageReceived).toHaveBeenCalledTimes(1)
        expect(wireEventsHandler.onTextMessageReceived).toHaveBeenCalledWith(textMessage)
        expect(wireEventsHandler.onAssetMessageReceived).not.toHaveBeenCalled()
      })

      it('should call onAssetMessageReceived for asset messages', async () => {
        const assetMessage = makeAssetMessage()
        vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(assetMessage)

        await processor.process(makeEvent())

        expect(wireEventsHandler.onAssetMessageReceived).toHaveBeenCalledTimes(1)
        expect(wireEventsHandler.onAssetMessageReceived).toHaveBeenCalledWith(assetMessage)
        expect(wireEventsHandler.onTextMessageReceived).not.toHaveBeenCalled()
      })

      it('should call onPingReceived for ping messages', async () => {
        const ping = makePing()
        vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(ping)

        await processor.process(makeEvent())

        expect(wireEventsHandler.onPingReceived).toHaveBeenCalledTimes(1)
        expect(wireEventsHandler.onPingReceived).toHaveBeenCalledWith(ping)
        expect(wireEventsHandler.onTextMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onAssetMessageReceived).not.toHaveBeenCalled()
      })

      it('should call onLocationMessageReceived for location messages', async () => {
        const locationMessage = makeLocationMessage()
        vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(locationMessage)

        await processor.process(makeEvent())

        expect(wireEventsHandler.onLocationMessageReceived).toHaveBeenCalledTimes(1)
        expect(wireEventsHandler.onLocationMessageReceived).toHaveBeenCalledWith(locationMessage)
        expect(wireEventsHandler.onTextMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onAssetMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onPingReceived).not.toHaveBeenCalled()
      })

      it('should call onMessageDeleted for deleted messages', async () => {
        const deletedMessage = makeDeletedMessage()
        vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(deletedMessage)

        await processor.process(makeEvent())

        expect(wireEventsHandler.onMessageDeleted).toHaveBeenCalledTimes(1)
        expect(wireEventsHandler.onMessageDeleted).toHaveBeenCalledWith(deletedMessage)
        expect(wireEventsHandler.onTextMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onAssetMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onPingReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onLocationMessageReceived).not.toHaveBeenCalled()
      })

      it('should call onMessageDelivered for receipt messages', async () => {
        const receipt = makeReceipt()
        vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(receipt)

        await processor.process(makeEvent())

        expect(wireEventsHandler.onMessageDelivered).toHaveBeenCalledTimes(1)
        expect(wireEventsHandler.onMessageDelivered).toHaveBeenCalledWith(receipt)
        expect(wireEventsHandler.onTextMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onAssetMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onPingReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onLocationMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onMessageDeleted).not.toHaveBeenCalled()
      })

      it('should call onMessageReactionReceived for reaction messages', async () => {
        const reaction = makeReaction()
        vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(reaction)

        await processor.process(makeEvent())

        expect(wireEventsHandler.onMessageReactionReceived).toHaveBeenCalledTimes(1)
        expect(wireEventsHandler.onMessageReactionReceived).toHaveBeenCalledWith(reaction)
        expect(wireEventsHandler.onTextMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onAssetMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onPingReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onLocationMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onMessageDeleted).not.toHaveBeenCalled()
        expect(wireEventsHandler.onMessageDelivered).not.toHaveBeenCalled()
      })

      it('should not forward unknown message types', async () => {
        vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(makeUnknownMessage())

        await processor.process(makeEvent())

        expect(wireEventsHandler.onTextMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onAssetMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onPingReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onLocationMessageReceived).not.toHaveBeenCalled()
        expect(wireEventsHandler.onMessageDeleted).not.toHaveBeenCalled()
        expect(wireEventsHandler.onMessageDelivered).not.toHaveBeenCalled()
        expect(wireEventsHandler.onMessageReactionReceived).not.toHaveBeenCalled()
      })

      it('should deserialize the message with the decrypted bytes, qualified conversation and decrypted sender', async () => {
        vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(makeTextMessage())

        await processor.process(makeEvent())

        expect(ProtobufDeserializer.toWireMessage).toHaveBeenCalledWith(
          decryptedPlaintext,
          qualifiedConversation,
          decryptedSender,
          eventDate
        )
      })

      it('should log an error when the decrypted sender differs from the backend event sender', async () => {
        vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(makeTextMessage())

        await processor.process(makeEvent({id: 'backend-sender', domain: 'example.com'}))

        expect(loggerMock.error).toHaveBeenCalledWith(
          'MLS message sender mismatch between decrypted message and backend event.',
          expect.objectContaining({
            decryptedSender: decryptedSender.toString(),
            eventSender: new QualifiedId('backend-sender', 'example.com').toString()
          })
        )
        expect(ProtobufDeserializer.toWireMessage).toHaveBeenCalledWith(
          decryptedPlaintext,
          qualifiedConversation,
          decryptedSender,
          eventDate
        )
      })
    })

    describe('exception handling', () => {
      it.each([
        ['WrongEpoch', new MlsError.WrongEpoch()],
        ['Other', new MlsError.Other({msg: "Couldn't find conversation"})]
      ])('should check if the conversation is out of sync on %s and not rethrow', async (_, mlsError) => {
        vi.mocked(coreCryptoService.decryptMlsMessage).mockRejectedValue(new CoreCryptoError.Mls({mlsError}))

        await expect(processor.process(makeEvent())).resolves.toBeUndefined()

        expect(mlsFallbackStrategy.verifyConversationOutOfSync).toHaveBeenCalledExactlyOnceWith(
          mlsGroupId,
          qualifiedConversation
        )
      })

      it.each([
        ['DuplicateMessage', new MlsError.DuplicateMessage()],
        ['SelfCommitIgnored', new MlsError.SelfCommitIgnored()],
        ['StaleCommit', new MlsError.StaleCommit()],
        ['StaleProposal', new MlsError.StaleProposal()],
        ['MessageEpochTooOld', new MlsError.MessageEpochTooOld()],
        ['UnmergedPendingGroup', new MlsError.UnmergedPendingGroup()]
      ])('should ignore %s without a re-sync', async (_, mlsError) => {
        vi.mocked(coreCryptoService.decryptMlsMessage).mockRejectedValue(new CoreCryptoError.Mls({mlsError}))

        await expect(processor.process(makeEvent())).resolves.toBeUndefined()

        expect(mlsFallbackStrategy.verifyConversationOutOfSync).not.toHaveBeenCalled()
      })

      it.each([
        ['BufferedCommit', new MlsError.BufferedCommit()],
        ['BufferedFutureMessage', new MlsError.BufferedFutureMessage()]
      ])('should check the conversation later on %s, as the commit may only be late', async (_, mlsError) => {
        vi.mocked(coreCryptoService.decryptMlsMessage).mockRejectedValue(new CoreCryptoError.Mls({mlsError}))

        await expect(processor.process(makeEvent())).resolves.toBeUndefined()

        expect(mlsFallbackStrategy.scheduleVerification).toHaveBeenCalledExactlyOnceWith(
          mlsGroupId,
          qualifiedConversation
        )
        expect(mlsFallbackStrategy.verifyConversationOutOfSync).not.toHaveBeenCalled()
      })

      it('should not treat an MLS error thrown by the events handler as a decryption failure', async () => {
        const handlerError = new CoreCryptoError.Mls({mlsError: new MlsError.WrongEpoch()})
        vi.mocked(ProtobufDeserializer.toWireMessage).mockReturnValue(makeTextMessage())
        vi.mocked(wireEventsHandler.onTextMessageReceived).mockRejectedValue(handlerError)

        await expect(processor.process(makeEvent())).rejects.toBe(handlerError)

        expect(mlsFallbackStrategy.verifyConversationOutOfSync).not.toHaveBeenCalled()
      })

      it('should rethrow unknown exceptions', async () => {
        const unknownError = new Error('unexpected error')
        vi.mocked(coreCryptoService.decryptMlsMessage).mockRejectedValue(unknownError)

        await expect(processor.process(makeEvent())).rejects.toThrow('unexpected error')

        expect(mlsFallbackStrategy.verifyConversationOutOfSync).not.toHaveBeenCalled()
      })
    })
  })
})
