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
import {type CommitBundle, ConversationId} from '@wireapp/core-crypto/native'
import {Encoder} from 'bazinga64'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {CoreCryptoClient} from '../../src/core/CoreCryptoClient.js'
import {CryptoClientId} from '../../src/model/CryptoClientId.js'
import type {DecryptedMlsMessage} from '../../src/model/DecryptedMlsMessage.js'
import {QualifiedId} from '../../src/model/QualifiedId.js'

// Uses the real CoreCrypto, as buffering depends on its version and on how its transactions are used
describe('MLS messages that arrive before the commit they depend on', () => {
  const aliceId = new QualifiedId('88a5cab0-9971-40ab-8b12-48fc1ba4a1a2', 'wire.test')
  const bobId = new QualifiedId('9ee0c5f0-1e0c-4d5c-9b5e-6fd1a7b0c001', 'wire.test')
  const appId = new QualifiedId('193908cf-2163-4b58-88a9-d2ceb1364ef2', 'wire.test')
  const groupIdBytes = new Uint8Array([1, 2, 3])
  const mlsGroupId = Encoder.toBase64(groupIdBytes).asString
  const groupId = () => new ConversationId(groupIdBytes)

  let storagePath: string
  let latestBundle: CommitBundle
  let alice: CoreCryptoClient
  let bob: CoreCryptoClient
  let app: CoreCryptoClient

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

  const encrypt = (client: CoreCryptoClient, text: string) =>
    client.encryptMlsMessage(groupId(), new TextEncoder().encode(text))

  const receive = (data: Uint8Array) => app.decryptMlsMessage(groupId(), data)

  const toTexts = ({bufferedMessages}: DecryptedMlsMessage) =>
    bufferedMessages.map(({plaintext, sender}) => [new TextDecoder().decode(plaintext), sender.id])

  beforeEach(async () => {
    storagePath = mkdtempSync(join(tmpdir(), 'wire-sdk-buffered-'))
    alice = await createClient(aliceId)
    bob = await createClient(bobId)
    app = await createClient(appId)
    const {ed25519} = (await alice.getMlsPublicKey()) as {ed25519: string}
    await alice.createConversation(mlsGroupId, new Uint8Array(Buffer.from(ed25519, 'base64')))
    await alice.addClientsToMlsConversation(mlsGroupId, [
      ...(await bob.mlsGenerateKeyPackages(1)),
      ...(await app.mlsGenerateKeyPackages(1))
    ])
    const welcome = latestBundle.welcome!.serialize()
    await bob.processWelcomeMessage(welcome)
    await app.processWelcomeMessage(welcome)
  })

  afterEach(() => rmSync(storagePath, {recursive: true, force: true}))

  it('should be returned with that commit, in order and with their own sender', async () => {
    await alice.updateKeyingMaterial(mlsGroupId)
    const {commit} = latestBundle
    await bob.decryptMlsMessage(groupId(), commit)

    await expect(receive(await encrypt(alice, 'first'))).rejects.toMatchObject({tag: 'Mls'})
    await expect(receive(await encrypt(bob, 'second'))).rejects.toMatchObject({tag: 'Mls'})

    expect(toTexts(await receive(commit))).toEqual([
      ['first', aliceId.id],
      ['second', bobId.id]
    ])
  })

  it('should be returned only once', async () => {
    await alice.updateKeyingMaterial(mlsGroupId)
    const {commit} = latestBundle
    await expect(receive(await encrypt(alice, 'early'))).rejects.toMatchObject({tag: 'Mls'})
    expect(toTexts(await receive(commit))).toEqual([['early', aliceId.id]])

    await alice.updateKeyingMaterial(mlsGroupId)

    expect(toTexts(await receive(latestBundle.commit))).toEqual([])
  })
})
