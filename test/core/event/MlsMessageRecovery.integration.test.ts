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

import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {type CommitBundle, ConversationId, GroupInfo} from '@wireapp/core-crypto/native'
import {Encoder} from 'bazinga64'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {CoreCryptoClient} from '../../../src/core/CoreCryptoClient.js'
import {MlsMessageEventProcessor} from '../../../src/core/event/MlsMessageEventProcessor.js'
import type {WireEventsHandler} from '../../../src/core/WireEventsHandler.js'
import {ProtobufSerializer} from '../../../src/mappers/protobuf/ProtobufSerializer.js'
import {CryptoClientId} from '../../../src/model/CryptoClientId.js'
import {QualifiedId} from '../../../src/model/QualifiedId.js'
import {TextMessage} from '../../../src/model/WireMessage.js'
import {MISSING_COMMIT_TIMEOUT_MS, MlsFallbackStrategy} from '../../../src/service/MlsFallbackStrategy.js'

// Two members using the real CoreCrypto, as the errors it throws cannot be verified with a mock
describe('MLS message recovery', () => {
  const conversationId = new QualifiedId('a7ca1dae-d430-40c9-b146-6a852610fc89', 'wire.test')
  const aliceId = new QualifiedId('88a5cab0-9971-40ab-8b12-48fc1ba4a1a2', 'wire.test')
  const appId = new QualifiedId('193908cf-2163-4b58-88a9-d2ceb1364ef2', 'wire.test')
  const groupIdBytes = new Uint8Array([1, 2, 3])
  const mlsGroupId = Encoder.toBase64(groupIdBytes).asString
  const groupId = () => new ConversationId(groupIdBytes)

  let storagePath: string
  let latestBundle: CommitBundle
  let alice: CoreCryptoClient
  let app: CoreCryptoClient
  let processor: MlsMessageEventProcessor
  let fallbackStrategy: MlsFallbackStrategy
  let receivedTexts: string[]

  const createClient = async (userId: QualifiedId) => {
    const transport = {
      sendCommitBundle: (bundle: CommitBundle) => {
        latestBundle = bundle
        return Promise.resolve()
      }
    }
    const client = await CoreCryptoClient.create(
      storagePath,
      userId.id,
      1,
      new Uint8Array(32).fill(1),
      transport as any
    )
    await client.initMlsClient(CryptoClientId.create(userId.id, 'aabbccdd11223344', userId.domain))
    return client
  }

  const receive = (data: Uint8Array) =>
    processor.process({
      type: 'conversation.mls-message-add',
      time: new Date(),
      data: Encoder.toBase64(data).asString,
      qualified_conversation: conversationId,
      qualified_from: aliceId
    })

  const encryptText = (text: string) =>
    alice.encryptMlsMessage(
      groupId(),
      ProtobufSerializer.toGenericMessageByteArray(TextMessage.create({conversationId, text, senderId: aliceId}))
    )

  const commit = async () => {
    await alice.updateKeyingMaterial(mlsGroupId)
    return latestBundle.commit
  }

  beforeEach(async () => {
    storagePath = mkdtempSync(join(tmpdir(), 'wire-sdk-recovery-'))
    alice = await createClient(aliceId)
    app = await createClient(appId)
    const {ed25519} = (await alice.getMlsPublicKey()) as {ed25519: string}
    await alice.createConversation(mlsGroupId, new Uint8Array(Buffer.from(ed25519, 'base64')))
    await alice.addClientsToMlsConversation(mlsGroupId, await app.mlsGenerateKeyPackages(1))
    await app.processWelcomeMessage(latestBundle.welcome!.serialize())

    const coreCryptoService = {
      decryptMlsMessage: (_: string, data: string) =>
        app.decryptMlsMessage(groupId(), new Uint8Array(Buffer.from(data, 'base64'))),
      conversationExists: () => app.conversationExists(groupId()),
      conversationEpoch: () => app.conversationEpoch(groupId()),
      joinMlsConversation: vi.fn((groupInfo: Uint8Array) => app.joinMlsConversation(new GroupInfo(groupInfo)))
    }
    const conversationService = {
      getConversationMLSGroupId: () => Promise.resolve(mlsGroupId),
      fetchEpoch: async () => Number(await alice.conversationEpoch(groupId())),
      // The backend returns the group info without the 4 byte MLS message header of the commit bundle
      getConversationGroupInfo: () => Promise.resolve(latestBundle.groupInfo.payload.slice(4))
    }
    receivedTexts = []
    const eventsHandler = {
      onTextMessageReceived: (message: TextMessage) => {
        receivedTexts.push(message.text)
        return Promise.resolve()
      }
    }
    fallbackStrategy = new MlsFallbackStrategy(coreCryptoService as any, conversationService as any)
    fallbackStrategy.startScheduledVerifications()
    processor = new MlsMessageEventProcessor(
      coreCryptoService as any,
      conversationService as any,
      fallbackStrategy,
      {} as any,
      eventsHandler as unknown as WireEventsHandler
    )
  })

  afterEach(() => {
    fallbackStrategy.stopScheduledVerifications()
    vi.useRealTimers()
    rmSync(storagePath, {recursive: true, force: true})
  })

  const expectAppReceivesNextMessage = async () => {
    // The app re-joined with a commit of its own, which the other member receives
    await alice.decryptMlsMessage(groupId(), latestBundle.commit)
    await receive(await encryptText('after re-sync'))
    expect(receivedTexts).toEqual(['after re-sync'])
  }

  it('should re-join and receive messages again after missing commits', async () => {
    await commit()
    await commit()

    await receive(await encryptText('missed'))

    expect(await app.conversationEpoch(groupId())).toBe((await alice.conversationEpoch(groupId())) + 1n)
    await expectAppReceivesNextMessage()
  })

  it('should re-join after a while when exactly one commit was missed', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    const epoch = await app.conversationEpoch(groupId())
    await commit()
    await receive(await encryptText('missed'))
    expect(await app.conversationEpoch(groupId())).toBe(epoch)

    vi.advanceTimersByTime(MISSING_COMMIT_TIMEOUT_MS)
    vi.useRealTimers()

    await vi.waitFor(async () => expect(await app.conversationEpoch(groupId())).toBe(epoch + 2n))
    await expectAppReceivesNextMessage()
  })

  it('should re-join when the MLS group is missing locally', async () => {
    await app.wipeConversation(groupId())

    await receive(await encryptText('missed'))

    expect(await app.conversationExists(groupId())).toBe(true)
    await expectAppReceivesNextMessage()
  })

  it('should not re-join right away on duplicate messages, or when a message arrives before its commit', async () => {
    const epoch = await app.conversationEpoch(groupId())
    const message = await encryptText('hello')
    await receive(message)
    await receive(message)
    await commit()
    await receive(await encryptText('early'))

    expect(receivedTexts).toEqual(['hello'])
    expect(await app.conversationEpoch(groupId())).toBe(epoch)
  })
})
