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
import {inject, injectable} from 'tsyringe'
import {ProtobufDeserializer} from '../../mappers/protobuf/ProtobufDeserializer.js'
import type {EventProcessor} from './EventProcessor.js'
import type {NewMLSMessageDTO} from '../../model/EventContentDTO.js'
import {CoreCryptoService} from '../CoreCryptoService.js'
import {ConversationService} from '../../api/ConversationService.js'
import {WireEventsHandler} from '../WireEventsHandler.js'
import {EVENT_PROCESSOR, WIRE_EVENTS_HANDLER} from '../../utils/DependencyInjectionTokens.js'
import {LoggerFactory} from '../../utils/logger/LoggerFactory.js'
import {MlsFallbackStrategy} from '../../service/MlsFallbackStrategy.js'
import {PendingProposalScheduler} from '../../service/PendingProposalScheduler.js'
import {QualifiedId} from '../../model/QualifiedId.js'
import {WireMessageType} from '../../model/WireMessage.js'
import type {DecryptedMlsApplicationMessage, DecryptedMlsMessage} from '../../model/DecryptedMlsMessage.js'

/**
 * Errors that are part of normal delivery. The message was already processed, or is not needed anymore.
 * The conversation is not out of sync.
 */
const EXPECTED_MLS_ERRORS = [
  MlsError.DuplicateMessage,
  MlsError.SelfCommitIgnored,
  MlsError.StaleCommit,
  MlsError.StaleProposal,
  MlsError.MessageEpochTooOld,
  MlsError.UnmergedPendingGroup
]

/** The message is buffered by CoreCrypto until the commit it depends on arrives. That commit may be late, or lost. */
const BUFFERED_MLS_ERRORS = [MlsError.BufferedCommit, MlsError.BufferedFutureMessage]

@injectable({token: EVENT_PROCESSOR})
export class MlsMessageEventProcessor implements EventProcessor<NewMLSMessageDTO> {
  private logger = LoggerFactory.getLogger(this.constructor.name)

  readonly eventType = 'conversation.mls-message-add' as const

  constructor(
    private coreCryptoService: CoreCryptoService,
    private conversationService: ConversationService,
    private mlsFallbackStrategy: MlsFallbackStrategy,
    private pendingProposalScheduler: PendingProposalScheduler,
    @inject(WIRE_EVENTS_HANDLER) private wireEventsHandler: WireEventsHandler
  ) {}

  async process(event: NewMLSMessageDTO): Promise<void> {
    const conversationId = new QualifiedId(event.qualified_conversation.id, event.qualified_conversation.domain)
    const mlsGroupId = await this.conversationService.getConversationMLSGroupId(conversationId)

    let decryptedMessage: DecryptedMlsMessage
    try {
      decryptedMessage = await this.coreCryptoService.decryptMlsMessage(mlsGroupId, event.data)
    } catch (exception) {
      await this.handleDecryptionFailure(exception, mlsGroupId, conversationId)
      return
    }

    const {message, bufferedMessages, commitDelaySeconds} = decryptedMessage

    if (commitDelaySeconds !== undefined) {
      const firingDate = new Date(event.time.getTime() + commitDelaySeconds * 1_000)
      this.pendingProposalScheduler.scheduleCommit(conversationId, firingDate)
    }

    await this.forwardBufferedMessages(bufferedMessages, conversationId, event.time)

    if (message === undefined) {
      this.logger.debug('Decryption success but no message, probably epoch update')
      return
    }

    const eventSender = new QualifiedId(event.qualified_from.id, event.qualified_from.domain)
    if (!QualifiedId.equals(message.sender, eventSender)) {
      this.logger.error('MLS message sender mismatch between decrypted message and backend event.', {
        decryptedSender: message.sender.toString(),
        eventSender: eventSender.toString()
      })
    }

    await this.forwardMessage(message, conversationId, event.time)
  }

  private async handleDecryptionFailure(
    exception: unknown,
    mlsGroupId: string,
    conversationId: QualifiedId
  ): Promise<void> {
    if (!CoreCryptoError.Mls.instanceOf(exception)) throw exception

    const {mlsError} = exception.inner
    if (EXPECTED_MLS_ERRORS.some((expectedError) => expectedError.instanceOf(mlsError))) {
      this.logger.debug(`Ignoring MLS message. reason: ${mlsError.tag}, conversationId: ${conversationId}`)
      return
    }

    if (BUFFERED_MLS_ERRORS.some((bufferedError) => bufferedError.instanceOf(mlsError))) {
      this.logger.debug(`MLS message is buffered. reason: ${mlsError.tag}, conversationId: ${conversationId}`)
      await this.mlsFallbackStrategy.scheduleVerification(mlsGroupId, conversationId)
      return
    }

    this.logger.warn(
      `Message decryption failed, checking if the conversation is out of sync. ` +
        `reason: ${mlsError.tag}, conversationId: ${conversationId}`,
      exception
    )
    await this.mlsFallbackStrategy.verifyConversationOutOfSync(mlsGroupId, conversationId)
  }

  /**
   * CoreCrypto returns these messages only once, so a failure in one of them does not stop the next ones.
   * Their sender is not compared with the event, which was sent by the author of the commit.
   */
  private async forwardBufferedMessages(
    bufferedMessages: DecryptedMlsApplicationMessage[],
    conversationId: QualifiedId,
    eventTime: Date
  ): Promise<void> {
    for (const bufferedMessage of bufferedMessages) {
      try {
        await this.forwardMessage(bufferedMessage, conversationId, eventTime)
      } catch (exception) {
        this.logger.error('Error processing buffered MLS message:', exception)
      }
    }
  }

  private async forwardMessage(
    decryptedMessage: DecryptedMlsApplicationMessage,
    conversationId: QualifiedId,
    eventTime: Date
  ): Promise<void> {
    const wireMessage = ProtobufDeserializer.toWireMessage(
      decryptedMessage.plaintext,
      conversationId,
      decryptedMessage.sender,
      eventTime
    )

    switch (wireMessage.type) {
      case WireMessageType.TEXT:
        await this.wireEventsHandler.onTextMessageReceived(wireMessage)
        break
      case WireMessageType.TEXT_EDITED:
        await this.wireEventsHandler.onTextMessageEdited(wireMessage)
        break
      case WireMessageType.ASSET:
        await this.wireEventsHandler.onAssetMessageReceived(wireMessage)
        break
      case WireMessageType.COMPOSITE_BUTTON_ACTION:
        await this.wireEventsHandler.onButtonClicked(wireMessage)
        break
      case WireMessageType.COMPOSITE_BUTTON_ACTION_CONFIRMATION:
        this.logger.debug('ButtonActionConfirmation event received.')
        break
      case WireMessageType.COMPOSITE:
        this.logger.debug('Composite event received.')
        break
      case WireMessageType.COMPOSITE_EDITED:
        this.logger.debug('CompositeEdited event received.')
        break
      case WireMessageType.PING:
        await this.wireEventsHandler.onPingReceived(wireMessage)
        break
      case WireMessageType.LOCATION:
        await this.wireEventsHandler.onLocationMessageReceived(wireMessage)
        break
      case WireMessageType.DELETED:
        await this.wireEventsHandler.onMessageDeleted(wireMessage)
        break
      case WireMessageType.RECEIPT:
        await this.wireEventsHandler.onMessageDelivered(wireMessage)
        break
      case WireMessageType.REACTION:
        await this.wireEventsHandler.onMessageReactionReceived(wireMessage)
        break
      case WireMessageType.UNKNOWN:
      default:
        this.logger.info('Unknown event received.')
    }
  }
}
