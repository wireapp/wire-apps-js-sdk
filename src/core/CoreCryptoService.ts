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

import {ConversationId, CoreCryptoError, GroupInfo, MlsError} from '@wireapp/core-crypto/native'
import {ClientsService} from '../api/ClientsService.js'
import {CryptoClientId} from '../model/CryptoClientId.js'
import {WIRE_CRYPTOGRAPHY_STORAGE_KEY, WIRE_STORAGE_PATH} from '../utils/DependencyInjectionTokens.js'
import {getCryptographyStoragePath} from '../utils/StoragePaths.js'
import {MlsService} from '../api/MlsService.js'
import {CoreCryptoClient} from './CoreCryptoClient.js'
import {CoreCryptoMlsTransport} from './CoreCryptoMlsTransport.js'
import {FeatureConfigsService} from '../api/FeatureConfigsService.js'
import {Decoder} from 'bazinga64'
import {inject, singleton} from 'tsyringe'
import {LoggerFactory} from '../utils/logger/LoggerFactory.js'
import type {QualifiedId} from '../model/QualifiedId.js'
import {AppProperties} from '../service/AppProperties.js'
import type {AddMembersToConversationResult} from '../api/model/AddMembersToConversationResult.js'
import {obfuscateClientId, obfuscateId} from '../utils/ObfuscateUtil.js'
import {type MlsPublicKeysResponse} from '../api/response/MlsPublicKeysResponse.js'
import {CryptographicSystemError, InvalidParameterError, MissingParameterError} from '../exception/WireException.js'
import type {ClaimedKeyPackagesResult} from '../model/ClaimedKeyPackagesResult.js'
import type {DecryptedMlsMessage} from '../model/DecryptedMlsMessage.js'

/**
 * Service that handles initialization of CoreCrypto and provides a high-level API for:
 * - Client initialization
 * - Key management
 * - Message encryption and decryption
 */
@singleton()
export class CoreCryptoService {
  private coreCryptoClient: CoreCryptoClient | undefined
  private logger = LoggerFactory.getLogger(this.constructor.name)
  private defaultCiphersuiteCode: number | undefined
  private appQualifiedId?: QualifiedId

  constructor(
    @inject(WIRE_CRYPTOGRAPHY_STORAGE_KEY) private cryptographyStorageKey: Uint8Array,
    @inject(WIRE_STORAGE_PATH) private storagePath: string,
    private featureConfigsService: FeatureConfigsService,
    private clientsService: ClientsService,
    private mlsService: MlsService,
    private mlsTransport: CoreCryptoMlsTransport,
    private appProperties: AppProperties
  ) {}

  private getApplicationQualifiedId(): QualifiedId {
    this.appQualifiedId ??= this.appProperties.getApplicationQualifiedId()
    return this.appQualifiedId
  }

  /**
   * Initializes the CoreCryptoClient.
   *
   * Must be called before anything else.
   */
  async initCoreCryptoClient(): Promise<void> {
    const appQualifiedId = this.getApplicationQualifiedId()
    this.defaultCiphersuiteCode = await this.featureConfigsService.getDefaultCipherSuite()

    if (!this.appProperties.hasDeviceId()) {
      this.logger.warn(
        `No stored deviceId found. Wiping cryptographic storage. userId: ${obfuscateId(appQualifiedId.id)}`
      )
      try {
        CoreCryptoClient.deleteClientStorage(getCryptographyStoragePath(this.storagePath), appQualifiedId.id)
      } catch (exception) {
        throw new CryptographicSystemError('Error when deleting stale cryptographic storage', exception as Error)
      }
    }

    this.coreCryptoClient = await CoreCryptoClient.create(
      getCryptographyStoragePath(this.storagePath),
      appQualifiedId.id,
      this.defaultCiphersuiteCode,
      this.cryptographyStorageKey,
      this.mlsTransport
    )
  }

  /**
   * Initializes existing client device or register a new client device.
   *
   * Must be called only after [this.initCoreCryptoClient] was called first.
   *
   * @note Saves the given deviceId (if first time for registration) into AppProperties
   */
  async initOrRegisterClient() {
    if (!this.coreCryptoClient) {
      throw new CryptographicSystemError('CoreCryptoClient is not initialized.')
    }

    const appQualifiedId = this.getApplicationQualifiedId()
    if (this.appProperties.hasDeviceId()) {
      const storedDeviceId = this.appProperties.getDeviceId()
      this.logger.info(`Loading MLS Client for deviceId: ${obfuscateClientId(storedDeviceId)}`)

      const cryptoClientId = CryptoClientId.create(appQualifiedId.id, storedDeviceId, appQualifiedId.domain)

      await this.coreCryptoClient.initMlsClient(cryptoClientId)
      this.appProperties.setShouldRejoinConversations(false)
    } else {
      this.logger.info("App doesn't have a client. Creating one.")
      this.logger.info(`Initializing Proteus Client. appId: ${obfuscateId(appQualifiedId.id)}`)
      await this.coreCryptoClient.initProteusClient()

      const proteusPreKeys = await this.coreCryptoClient.generateProteusPreKeys()
      const proteusLastPreKey = await this.coreCryptoClient.generateProteusLastPreKey()

      let registeredDeviceId
      try {
        registeredDeviceId = await this.clientsService.registerClient(proteusPreKeys, proteusLastPreKey)
      } catch (exception) {
        throw new CryptographicSystemError('Error when registering client', exception as Error)
      }

      this.appProperties.setDeviceId(registeredDeviceId)

      const cryptoClientId = CryptoClientId.create(appQualifiedId.id, registeredDeviceId, appQualifiedId.domain)

      this.logger.info(
        `Initializing MLS Client. userId: ${obfuscateId(appQualifiedId.id)}, deviceId: ${obfuscateClientId(registeredDeviceId)}`
      )

      await this.coreCryptoClient.initMlsClient(cryptoClientId)
      await this.uploadClientWithMlsPublicKey()
      try {
        await this.uploadMlsKeyPackages()
      } catch (exception) {
        this.logger.error('Failed to upload initial MLS key packages; scheduled replenishment will retry', exception)
      }

      this.appProperties.setShouldRejoinConversations(true)
    }
  }

  private conversationIdFromMlsGroupId(mlsGroupId: string): ConversationId {
    const mlsGroupIdBytes = Decoder.fromBase64(mlsGroupId).asBytes
    return new ConversationId(mlsGroupIdBytes)
  }

  private async uploadClientWithMlsPublicKey() {
    const mlsPublicKeys = await this.coreCryptoClient!.getMlsPublicKey()
    await this.clientsService.updateClientWithMlsPublicKey(mlsPublicKeys)
  }

  private async uploadMlsKeyPackages() {
    const keyPackages = await this.coreCryptoClient!.mlsGenerateKeyPackages()
    await this.mlsService.uploadMlsKeyPackages(keyPackages)
  }

  async processWelcomeMessage(welcomeMessageBytes: Uint8Array, groupInfoBytes: Uint8Array) {
    try {
      await this.coreCryptoClient!.processWelcomeMessage(welcomeMessageBytes)
    } catch (exception) {
      if (CoreCryptoError.Mls.instanceOf(exception) && MlsError.OrphanWelcome.instanceOf(exception.inner.mlsError)) {
        this.logger.warn('Cannot process welcome message, asking to join the conversation')
        await this.joinMlsConversation(groupInfoBytes)
      } else {
        this.logger.error('Cannot process welcome message', exception)
      }
    }
  }

  async hasTooFewKeyPackageCount() {
    return this.coreCryptoClient!.hasTooFewKeyPackageCount()
  }

  async mlsGenerateKeyPackages(): Promise<Uint8Array[]> {
    return await this.coreCryptoClient!.mlsGenerateKeyPackages()
  }

  getDefaultCiphersuiteCode(): number {
    if (this.defaultCiphersuiteCode === undefined) {
      throw new CryptographicSystemError('CoreCryptoClient is not initialized.')
    }
    return this.defaultCiphersuiteCode
  }

  async encryptMlsMessage(mlsGroupId: string, message: Uint8Array): Promise<Uint8Array> {
    const mlsGroupIdBytes = Decoder.fromBase64(mlsGroupId).asBytes
    return await this.coreCryptoClient!.encryptMlsMessage(new ConversationId(mlsGroupIdBytes), message)
  }

  async decryptMlsMessage(mlsGroupId: string, encryptedMessage: string): Promise<DecryptedMlsMessage | undefined> {
    const mlsGroupIdBytes = Decoder.fromBase64(mlsGroupId).asBytes
    const encryptedMessageBytes = Decoder.fromBase64(encryptedMessage).asBytes

    return await this.coreCryptoClient!.decryptMlsMessage(new ConversationId(mlsGroupIdBytes), encryptedMessageBytes)
  }

  async wipeConversation(mlsGroupId: string) {
    const conversationId = this.conversationIdFromMlsGroupId(mlsGroupId)
    await this.coreCryptoClient!.wipeConversation(conversationId)
  }

  async conversationExists(mlsGroupId: string) {
    const mlsGroupIdBytes = Decoder.fromBase64(mlsGroupId).asBytes
    return await this.coreCryptoClient!.conversationExists(new ConversationId(mlsGroupIdBytes))
  }

  async conversationEpoch(mlsGroupId: string) {
    const mlsGroupIdBytes = Decoder.fromBase64(mlsGroupId).asBytes
    return await this.coreCryptoClient!.conversationEpoch(new ConversationId(mlsGroupIdBytes))
  }

  async joinMlsConversation(groupInfoBytes: Uint8Array): Promise<void> {
    await this.coreCryptoClient!.joinMlsConversation(new GroupInfo(groupInfoBytes))
  }

  async claimKeyPackages(members: QualifiedId[]): Promise<ClaimedKeyPackagesResult> {
    return await this.mlsService.claimKeyPackages(members, this.getDefaultCiphersuiteCode())
  }

  async addClientsToMlsConversation(
    mlsGroupId: string,
    members: QualifiedId[]
  ): Promise<AddMembersToConversationResult> {
    this.logger.debug(`Adding ${members.length} clients to MLS group id: ${obfuscateId(mlsGroupId)}`)
    if (members.length === 0) {
      throw new InvalidParameterError('List of members cannot be empty.')
    }

    return await this.addClaimedClientsToMlsConversation(mlsGroupId, await this.claimKeyPackages(members))
  }

  /**
   * Adds clients whose key packages were already claimed with {@link CoreCryptoService.claimKeyPackages}.
   *
   * Group and channel creation can get here without any key packages. The commit is still needed then,
   * to establish the conversation on the backend with only the app in it.
   */
  async addClaimedClientsToMlsConversation(
    mlsGroupId: string,
    claimedKeyPackagesResult: ClaimedKeyPackagesResult
  ): Promise<AddMembersToConversationResult> {
    if (claimedKeyPackagesResult.keyPackages.length === 0) {
      await this.coreCryptoClient!.updateKeyingMaterial(mlsGroupId)
    } else {
      await this.coreCryptoClient!.addClientsToMlsConversation(mlsGroupId, claimedKeyPackagesResult.keyPackages)
    }

    this.logger.debug(
      `Added ${claimedKeyPackagesResult.successUsers.length} clients to MLS group id: ${obfuscateId(mlsGroupId)}`
    )
    return {
      membersAdded: claimedKeyPackagesResult.successUsers,
      membersFailedToAdd: claimedKeyPackagesResult.failedUsers
    }
  }

  async removeClientsFromMlsConversation(mlsGroupId: string, clientIds: CryptoClientId[]) {
    this.logger.debug(`Removing ${clientIds.length} clients from MLS group id: ${obfuscateId(mlsGroupId)}`)
    await this.coreCryptoClient!.removeClientsFromMlsConversation(mlsGroupId, clientIds)
    this.logger.debug(`Removed ${clientIds.length} clients from MLS group id: ${obfuscateId(mlsGroupId)}`)
  }

  /**
   * @throws {MissingParameterError} if there is no removal key, without which the conversation cannot be created
   */
  async getRequiredRemovalKey(mlsGroupId: string, mlsPublicKeysResponse?: MlsPublicKeysResponse): Promise<Uint8Array> {
    const cipherSuite = CoreCryptoClient.getMlsCiphersuiteName(this.getDefaultCiphersuiteCode())
    const removalKey = await this.mlsService.getRemovalKey(cipherSuite, mlsPublicKeysResponse)
    if (removalKey == null) {
      throw new MissingParameterError(
        `No Public Keys found, skipping creating a conversation. mlsGroupId: ${obfuscateId(mlsGroupId)}`
      )
    }
    return removalKey
  }

  async establishMlsConversation(
    mlsGroupId: string,
    mlsPublicKeysResponse?: MlsPublicKeysResponse // Exists only for 1-1 conversations
  ): Promise<void> {
    if (!mlsGroupId) {
      throw new MissingParameterError('mlsGroupId is required to establish an MLS conversation.')
    }

    const removalKey = await this.getRequiredRemovalKey(mlsGroupId, mlsPublicKeysResponse)

    try {
      this.logger.debug(`Creating MLS conversation in CoreCrypto. mlsGroupId: ${obfuscateId(mlsGroupId)}`)
      await this.coreCryptoClient!.createConversation(mlsGroupId, removalKey)
    } catch (exception) {
      if (
        CoreCryptoError.Mls.instanceOf(exception) &&
        MlsError.ConversationAlreadyExists.instanceOf(exception.inner.mlsError)
      ) {
        throw new CryptographicSystemError(`Conversation already exists. mlsGroupId: ${obfuscateId(mlsGroupId)}`)
      }
      this.logger.error(`Failed to create MLS conversation. mlsGroupId: ${obfuscateId(mlsGroupId)}`, exception)
    }
  }
}
