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
import {CoreCryptoError, MlsError} from '@wireapp/core-crypto/native'
import {Encoder} from 'bazinga64'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import type {MlsService} from '../../src/api/MlsService.js'
import {CoreCryptoClient} from '../../src/core/CoreCryptoClient.js'
import {CoreCryptoMlsTransport} from '../../src/core/CoreCryptoMlsTransport.js'
import {WireApiException} from '../../src/exception/WireApiException.js'
import {CryptoClientId} from '../../src/model/CryptoClientId.js'

// Uses the real CoreCrypto: how it reacts to transport failures cannot be verified with a mock
describe('CoreCryptoMlsTransport', () => {
  const userId = '88a5cab0-9971-40ab-8b12-48fc1ba4a1a2'
  const mlsGroupId = Encoder.toBase64(new Uint8Array([1, 2, 3])).asString
  let storagePath: string
  let uploadCommitBundle: ReturnType<typeof vi.fn<(commitBundle: Uint8Array) => Promise<void>>>
  let client: CoreCryptoClient

  beforeEach(async () => {
    storagePath = mkdtempSync(join(tmpdir(), 'wire-sdk-transport-'))
    uploadCommitBundle = vi.fn<(commitBundle: Uint8Array) => Promise<void>>().mockResolvedValue(undefined)
    const transport = new CoreCryptoMlsTransport({uploadCommitBundle} as unknown as MlsService)
    client = await CoreCryptoClient.create(storagePath, userId, 1, new Uint8Array(32).fill(1), transport)
    await client.initMlsClient(CryptoClientId.create(userId, 'aabbccdd11223344', 'wire.test'))
    // Any Ed25519 public key is accepted as the external sender, use the one of the client itself
    const {ed25519} = (await client.getMlsPublicKey()) as {ed25519: string}
    await client.createConversation(mlsGroupId, new Uint8Array(Buffer.from(ed25519, 'base64')))
  })

  afterEach(() => rmSync(storagePath, {recursive: true, force: true}))

  it('should upload the commit and resolve when the backend accepts it', async () => {
    await client.updateKeyingMaterial(mlsGroupId)

    expect(uploadCommitBundle).toHaveBeenCalledExactlyOnceWith(expect.any(Uint8Array))
  })

  it.each([
    [
      'the backend rejects the commit',
      new WireApiException({code: 409, label: 'mls-stale-message', message: 'epoch too old'}),
      'mls-stale-message'
    ],
    ['the request fails', new Error('network down'), 'Error: network down']
  ])('should reject the operation when %s, and allow to commit again', async (_, failure, reason) => {
    uploadCommitBundle.mockRejectedValueOnce(failure)

    const error: unknown = await client.updateKeyingMaterial(mlsGroupId).then(
      () => undefined,
      (exception: unknown) => exception
    )

    expect(CoreCryptoError.Mls.instanceOf(error)).toBe(true)
    const {mlsError} = (error as InstanceType<typeof CoreCryptoError.Mls>).inner
    expect(MlsError.MessageRejected.instanceOf(mlsError)).toBe(true)
    expect(mlsError).toHaveProperty('inner.reason', reason)
    await expect(client.updateKeyingMaterial(mlsGroupId)).resolves.toBeUndefined()
  })
})
