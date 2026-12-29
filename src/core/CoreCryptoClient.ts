/*
 * Wire
 * Copyright (C) 2025 Wire Swiss GmbH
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

import {
  BufferedDecryptedMessage,
  CipherSuite,
  ClientId,
  ConversationId,
  CoreCrypto,
  CoreCryptoError,
  Credential,
  CredentialRef,
  Database,
  DatabaseKey,
  DecryptedMessage,
  DeviceId,
  ExternalSender,
  GroupInfo,
  KeyPackage,
  MlsError,
  proteusLastResortPrekeyId,
  Uuid,
  Welcome
} from '@wireapp/core-crypto/native'
import type {CryptoClientId} from '../model/CryptoClientId.js'
import {CoreCryptoMlsTransport} from './CoreCryptoMlsTransport.js'
import type {MlsPublicKeys} from '../model/MlsPublicKeys.js'
import {PreKeyCrypto} from '../model/PreKeyCrypto.js'
import {Decoder, Encoder} from 'bazinga64'
import {LoggerFactory} from '../utils/logger/LoggerFactory.js'
import {obfuscateId} from '../utils/ObfuscateUtil.js'
import {join} from 'node:path'
import {CryptographicSystemError} from '../exception/WireException.js'
import {rmSync} from 'node:fs'
import {QualifiedId} from '../model/QualifiedId.js'
import type {DecryptedMlsApplicationMessage, DecryptedMlsMessage} from '../model/DecryptedMlsMessage.js'

export const MLS_DEFAULT_KEY_PACKAGE_COUNT = 100

// TODO: Baris: If we can find a way to make this class only reachable from CoreCryptoService, that will be awesome.
export class CoreCryptoClient {
  private logger = LoggerFactory.getLogger(this.constructor.name)

  private ciphersuite: CipherSuite
  private mlsTransport: CoreCryptoMlsTransport
  private coreCrypto: CoreCrypto
  private credential?: CredentialRef

  private constructor(ciphersuite: number, mlsTransport: CoreCryptoMlsTransport, coreCrypto: CoreCrypto) {
    this.ciphersuite = ciphersuite
    this.mlsTransport = mlsTransport
    this.coreCrypto = coreCrypto
  }

  static async create(
    cryptographyStoragePath: string,
    userId: string,
    ciphersuiteCode: number,
    cryptographyStorageKey: Uint8Array,
    mlsTransport: CoreCryptoMlsTransport
  ): Promise<CoreCryptoClient> {
    const db = await Database.open(
      this.clientStoragePath(cryptographyStoragePath, userId),
      new DatabaseKey(cryptographyStorageKey)
    )
    const coreCrypto = CoreCrypto.new(db)

    const coreCryptoClient = new CoreCryptoClient(this.getMlsCiphersuiteName(ciphersuiteCode), mlsTransport, coreCrypto)

    return coreCryptoClient
  }

  static clientStoragePath(cryptographyStoragePath: string, userId: string): string {
    return join(cryptographyStoragePath, userId)
  }

  static deleteClientStorage(cryptographyStoragePath: string, userId: string): void {
    const storagePath = this.clientStoragePath(cryptographyStoragePath, userId)
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${storagePath}${suffix}`, {recursive: true, force: true})
    }
  }

  static getMlsCiphersuiteName(ciphersuiteCode: number): CipherSuite {
    switch (ciphersuiteCode) {
      case 1:
        return CipherSuite.Mls128Dhkemx25519Aes128gcmSha256Ed25519
      case 2:
        return CipherSuite.Mls128Dhkemp256Aes128gcmSha256P256
      case 3:
        return CipherSuite.Mls128Dhkemx25519Chacha20poly1305Sha256Ed25519
      case 4:
        return CipherSuite.Mls256Dhkemx448Aes256gcmSha512Ed448
      case 5:
        return CipherSuite.Mls256Dhkemp521Aes256gcmSha512P521
      case 6:
        return CipherSuite.Mls256Dhkemx448Chacha20poly1305Sha512Ed448
      case 7:
        return CipherSuite.Mls256Dhkemp384Aes256gcmSha384P384
      default:
        return CipherSuite.Mls128Dhkemx25519Aes128gcmSha256Ed25519
    }
  }

  async initMlsClient(cryptoClientId: CryptoClientId) {
    const clientId = new ClientId(
      new Uuid(cryptoClientId.userId),
      DeviceId.fromHexString(cryptoClientId.deviceId),
      cryptoClientId.userDomain
    )

    await this.coreCrypto.transaction(async (context) => {
      await context.mlsInit(clientId, this.mlsTransport)

      const credentials = await this.coreCrypto.getCredentials()
      if (credentials.length == 0) {
        this.logger.info(`Creating CoreCrypto Credential`)
        const credential = Credential.basic(this.ciphersuite, clientId)
        this.credential = await context.addCredential(credential)
      } else {
        this.logger.info(`Loading CoreCrypto Credential`)
        this.credential = credentials[0]!
      }
    })
  }

  async mlsGenerateKeyPackages(count: number = MLS_DEFAULT_KEY_PACKAGE_COUNT): Promise<Uint8Array[]> {
    return await this.coreCrypto.transaction(async (context) => {
      const keyPackages: Uint8Array[] = []
      for (let i = 0; i < count; i++) {
        const kp = await context.generateKeyPackage(this.credential!)
        keyPackages.push(kp.serialize())
      }

      return keyPackages
    })
  }

  async getMlsPublicKey(): Promise<MlsPublicKeys> {
    const key = await this.coreCrypto.publicKey(this.credential!)
    const encodedKey = Encoder.toBase64(key).asString

    switch (this.ciphersuite) {
      case CipherSuite.Mls128Dhkemp256Aes128gcmSha256P256:
        return {ecdsa_secp256r1_sha256: encodedKey}

      case CipherSuite.Mls256Dhkemp384Aes256gcmSha384P384:
        return {ecdsa_secp384r1_sha384: encodedKey}

      case CipherSuite.Mls256Dhkemp521Aes256gcmSha512P521:
        return {ecdsa_secp521r1_sha512: encodedKey}

      case CipherSuite.Mls128Dhkemx25519Chacha20poly1305Sha256Ed25519:
      case CipherSuite.Mls128Dhkemx25519Aes128gcmSha256Ed25519:
        return {ed25519: encodedKey}

      case CipherSuite.Mls256Dhkemx448Aes256gcmSha512Ed448:
      case CipherSuite.Mls256Dhkemx448Chacha20poly1305Sha512Ed448:
        throw new CryptographicSystemError(`Unsupported ciphersuite`)

      default:
        throw new CryptographicSystemError(`Unknown ciphersuite`)
    }
  }

  async initProteusClient() {
    await this.coreCrypto.transaction(async (context) => {
      await context.proteusInit()
    })
  }

  async generateProteusPreKeys(
    from: number = this.PROTEUS_PREKEYS_FROM_COUNT,
    count: number = this.PROTEUS_PREKEYS_MAX_COUNT
  ): Promise<PreKeyCrypto[]> {
    return await this.coreCrypto.transaction(async (context) => {
      const preKeys: PreKeyCrypto[] = await Promise.all(
        Array.from({length: count}, async (__, index) => {
          const updatedIndex = from + index
          const id = updatedIndex & 0xffff
          const data = await context.proteusNewPrekey(id)

          return new PreKeyCrypto(id, Encoder.toBase64(data).asString)
        })
      )

      return preKeys
    })
  }

  async generateProteusLastPreKey(): Promise<PreKeyCrypto> {
    return await this.coreCrypto.transaction(async (context) => {
      const proteusLastPreKeyId = proteusLastResortPrekeyId()
      const proteusLastPreKeyValue = await context.proteusLastResortPrekey()

      return new PreKeyCrypto(proteusLastPreKeyId, Encoder.toBase64(proteusLastPreKeyValue).asString)
    })
  }

  async encryptMlsMessage(mlsGroupId: ConversationId, message: Uint8Array): Promise<Uint8Array> {
    return await this.coreCrypto.transaction(async (context) => {
      return await context.encryptMessage(mlsGroupId, message)
    })
  }

  /**
   * Decrypts an MLS message. When it depends on a commit that did not arrive yet, CoreCrypto buffers it
   * and its error is thrown. The message is returned in `bufferedMessages` once that commit is decrypted.
   */
  async decryptMlsMessage(mlsGroupId: ConversationId, encryptedMessageBytes: Uint8Array): Promise<DecryptedMlsMessage> {
    let bufferedError: unknown
    const decryptedMessage = await this.coreCrypto.transaction(async (context) => {
      try {
        return await context.decryptMessage(mlsGroupId, encryptedMessageBytes)
      } catch (exception) {
        // Throwing here would roll back the message CoreCrypto just buffered
        if (!this.isBufferedMessageError(exception)) throw exception
        bufferedError = exception
        return undefined
      }
    })

    if (decryptedMessage === undefined) throw bufferedError

    if (DecryptedMessage.Text.instanceOf(decryptedMessage)) {
      return {message: this.toApplicationMessage(decryptedMessage), bufferedMessages: []}
    }

    return {
      bufferedMessages: this.getBufferedMessages(decryptedMessage)
        .filter((bufferedMessage) => BufferedDecryptedMessage.Text.instanceOf(bufferedMessage))
        .map((bufferedMessage) => this.toApplicationMessage(bufferedMessage)),
      commitDelaySeconds: this.getCommitDelaySeconds(decryptedMessage)
    }
  }

  private isBufferedMessageError(exception: unknown): boolean {
    if (!CoreCryptoError.Mls.instanceOf(exception)) return false

    const {mlsError} = exception.inner
    return MlsError.BufferedFutureMessage.instanceOf(mlsError) || MlsError.BufferedCommit.instanceOf(mlsError)
  }

  private getBufferedMessages(decryptedMessage: DecryptedMessage): BufferedDecryptedMessage[] {
    return DecryptedMessage.Commit.instanceOf(decryptedMessage) ? (decryptedMessage.inner.bufferedMessages ?? []) : []
  }

  private toApplicationMessage({
    inner
  }: {
    inner: {plaintext: Uint8Array; senderClientId: ClientId}
  }): DecryptedMlsApplicationMessage {
    const senderClientId = inner.senderClientId.deserialize()
    return {
      plaintext: inner.plaintext,
      sender: new QualifiedId(senderClientId.userId.toString(), senderClientId.domain)
    }
  }

  /**
   * Returns the shortest commit delay of the received proposal, or of the proposals buffered until the received commit.
   * Undefined when there is nothing to commit, or when this client is the one being removed.
   */
  private getCommitDelaySeconds(decryptedMessage: DecryptedMessage): number | undefined {
    const delays: (bigint | undefined)[] = []

    if (DecryptedMessage.Proposal.instanceOf(decryptedMessage)) {
      delays.push(decryptedMessage.inner.delay)
    }

    for (const bufferedMessage of this.getBufferedMessages(decryptedMessage)) {
      if (BufferedDecryptedMessage.Proposal.instanceOf(bufferedMessage)) {
        delays.push(bufferedMessage.inner.delay)
      }
    }

    const definedDelays = delays.filter((delay) => delay !== undefined).map(Number)
    return definedDelays.length === 0 ? undefined : Math.min(...definedDelays)
  }

  /**
   * Commits the pending proposals of the conversation and sends the commit through the MLS transport.
   * No-op when there are no pending proposals.
   */
  async commitPendingProposals(mlsGroupId: ConversationId): Promise<void> {
    await this.coreCrypto.transaction(async (context) => {
      await context.commitPendingProposals(mlsGroupId)
    })
  }

  async processWelcomeMessage(welcomeMessageBytes: Uint8Array) {
    await this.coreCrypto.transaction(async (context) => {
      await context.processWelcomeMessage(new Welcome(welcomeMessageBytes))
    })
  }

  async hasTooFewKeyPackageCount(): Promise<boolean> {
    const packageCount = await this.coreCrypto.transaction(async (context) => {
      return (await context.getKeyPackages()).length
    })
    return packageCount < MLS_DEFAULT_KEY_PACKAGE_COUNT / 2
  }

  async wipeConversation(mlsGroupId: ConversationId) {
    this.logger.debug('Conversation will be deleted from CoreCrypto. mlsGroupId: {}', obfuscateId(String(mlsGroupId)))
    await this.coreCrypto.transaction(async (context) => {
      await context.wipeConversation(mlsGroupId)
      this.logger.debug('Conversation is deleted from CoreCrypto. mlsGroupId: {}', obfuscateId(String(mlsGroupId)))
    })
  }

  async conversationExists(mlsGroupId: ConversationId): Promise<boolean> {
    return await this.coreCrypto.transaction(async (context) => {
      return await context.conversationExists(mlsGroupId)
    })
  }

  async conversationEpoch(mlsGroupId: ConversationId): Promise<bigint> {
    return await this.coreCrypto.transaction(async (context) => {
      return await context.conversationEpoch(mlsGroupId)
    })
  }

  async joinMlsConversation(groupInfo: GroupInfo): Promise<void> {
    await this.coreCrypto.transaction(async (context) => {
      await context.joinByExternalCommit(groupInfo, this.credential!)
    })
  }

  /**
   * Creates a conversation in CoreCrypto.
   *
   * @param ConversationId Group ID from creating the conversation on the backend
   * @param externalSenders Keys fetched from backend for validating external remove proposals
   */
  async createConversation(mlsGroupId: string, removalKey: Uint8Array) {
    await this.coreCrypto.transaction(async (context) => {
      const mlsGroupIdBytes = Decoder.fromBase64(mlsGroupId).asBytes

      await context.createConversation(
        new ConversationId(mlsGroupIdBytes),
        this.credential!,
        ExternalSender.parse(removalKey, this.credential!.signatureScheme())
      )
    })
  }

  async updateKeyingMaterial(mlsGroupId: string) {
    await this.coreCrypto.transaction(async (context) => {
      const mlsGroupIdBytes = Decoder.fromBase64(mlsGroupId).asBytes
      await context.updateKeyingMaterial(new ConversationId(mlsGroupIdBytes))
    })
  }

  /**
   * Alternative way to add members (clients) to an MLS conversation.
   * Instead of creating a join request accepted by the new client,
   * this method directly adds members (clients) to a conversation.
   */
  async addClientsToMlsConversation(mlsGroupId: string, keyPackages: Uint8Array[]) {
    await this.coreCrypto.transaction(async (context) => {
      const mlsGroupIdBytes = Decoder.fromBase64(mlsGroupId).asBytes
      await context.addClientsToConversation(
        new ConversationId(mlsGroupIdBytes),
        keyPackages.map((keyPackage) => new KeyPackage(keyPackage))
      )
    })
  }

  async removeClientsFromMlsConversation(mlsGroupId: string, cryptoClientIds: CryptoClientId[]) {
    this.logger.debug(
      `Clients will be removed from the conversation in CoreCrypto. mlsGroupId: ${obfuscateId(mlsGroupId)}`
    )

    await this.coreCrypto.transaction(async (context) => {
      const mlsGroupIdBytes = Decoder.fromBase64(mlsGroupId).asBytes
      const clientIds: ClientId[] = cryptoClientIds.map(
        (cryptoClientId: CryptoClientId) =>
          new ClientId(
            new Uuid(cryptoClientId.userId),
            DeviceId.fromHexString(cryptoClientId.deviceId),
            cryptoClientId.userDomain
          )
      )

      await context.removeClientsFromConversation(new ConversationId(mlsGroupIdBytes), clientIds)

      this.logger.debug(
        `Clients are removed from the conversation in CoreCrypto. mlsGroupId: ${obfuscateId(mlsGroupId)}`
      )
    })
  }

  private PROTEUS_PREKEYS_FROM_COUNT: number = 0
  private PROTEUS_PREKEYS_MAX_COUNT: number = 10
}
