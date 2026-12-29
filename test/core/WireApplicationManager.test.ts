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

import {afterEach, describe, expect, it, vi} from 'vitest'
import {WireApplicationManager} from '../../src/core/WireApplicationManager.js'
import {QualifiedId} from '../../src/model/QualifiedId.js'
import type {WireUser} from '../../src/model/WireUser.js'
import {Ping, TextMessage} from '../../src/model/WireMessage.js'
import {ProtobufSerializer} from '../../src/mappers/protobuf/ProtobufSerializer.js'
import {TeamId} from '../../src/model/TeamId.js'
import {TypingStatus} from '../../src/model/conversation/TypingStatus.js'

describe('WireApplicationManager', () => {
  const conversationId = new QualifiedId('conversation-id', 'wire.com')
  const appQualifiedId = new QualifiedId('app-id', 'wire.com')

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const createManager = ({
    coreCryptoService = {},
    conversationService = {},
    mlsService = {},
    assetsTransferService = {},
    userService = {},
    appProperties = {},
    mlsFallbackStrategy = {}
  }: {
    coreCryptoService?: any
    conversationService?: any
    mlsService?: any
    assetsTransferService?: any
    userService?: any
    appProperties?: any
    mlsFallbackStrategy?: any
  } = {}) =>
    new WireApplicationManager(
      coreCryptoService as any,
      conversationService as any,
      mlsService as any,
      assetsTransferService as any,
      userService as any,
      appProperties as any,
      mlsFallbackStrategy as any
    )

  describe('application identity', () => {
    it('returns and caches the stored application qualified id', () => {
      const appProperties = {
        getApplicationQualifiedId: vi.fn().mockReturnValue(appQualifiedId)
      }
      const manager = createManager({appProperties})

      expect(manager.getApplicationQualifiedId()).toEqual(appQualifiedId)
      expect(manager.getApplicationQualifiedId()).toEqual(appQualifiedId)
      expect(appProperties.getApplicationQualifiedId).toHaveBeenCalledOnce()
    })

    it('returns the stored application team id', () => {
      const appTeamId = new TeamId('team-id')
      const appProperties = {
        getApplicationTeamId: vi.fn().mockReturnValue(appTeamId)
      }
      const manager = createManager({appProperties})

      expect(manager.getApplicationTeamId()).toEqual(appTeamId)
      expect(appProperties.getApplicationTeamId).toHaveBeenCalledOnce()
    })
  })

  describe('processWithTypingIndicator', () => {
    it('runs work immediately without waiting for started or cleanup', async () => {
      vi.useFakeTimers()
      const sendTypingStatus = vi.fn(() => new Promise<void>(() => {}))
      const manager = createManager({conversationService: {sendTypingStatus}})
      const process = vi.fn(async () => 'done')
      const result = manager.processWithTypingIndicator(conversationId, process)

      expect(process).toHaveBeenCalledOnce()
      await expect(result).resolves.toBe('done')
      expect(sendTypingStatus).toHaveBeenCalledWith(conversationId, TypingStatus.STARTED)
    })

    it('keeps the result when the first started fails', async () => {
      const sendTypingStatus = vi.fn().mockRejectedValueOnce(new Error('start failed')).mockResolvedValue(undefined)
      const manager = createManager({conversationService: {sendTypingStatus}})

      await expect(manager.processWithTypingIndicator(conversationId, async () => 'done')).resolves.toBe('done')
      await vi.waitFor(() => expect(sendTypingStatus).toHaveBeenCalledWith(conversationId, TypingStatus.STOPPED))
    })

    it('preserves work failures when stopped fails', async () => {
      const error = new Error('work failed')
      const sendTypingStatus = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('stop failed'))
      const manager = createManager({conversationService: {sendTypingStatus}})

      await expect(
        manager.processWithTypingIndicator(conversationId, async () => {
          throw error
        })
      ).rejects.toBe(error)
      await vi.waitFor(() => expect(sendTypingStatus).toHaveBeenCalledWith(conversationId, TypingStatus.STOPPED))
    })
  })

  describe('sendMessage', () => {
    const makeSendDependencies = () => ({
      coreCryptoService: {
        commitPendingProposals: vi.fn().mockResolvedValue(undefined),
        encryptMlsMessage: vi.fn().mockResolvedValue(new Uint8Array([4, 5, 6]))
      },
      conversationService: {
        getConversationById: vi.fn().mockResolvedValue({
          id: 'conversation-id',
          domain: 'wire.com',
          name: null,
          teamId: null,
          mlsGroupId: 'mls-group-id',
          creationDate: null,
          type: 0,
          messageTimer: null
        })
      },
      mlsService: {
        sendMessage: vi.fn().mockResolvedValue(undefined)
      },
      appProperties: {
        getApplicationQualifiedId: vi.fn().mockReturnValue(appQualifiedId)
      }
    })

    it('commits pending proposals before encrypting', async () => {
      const dependencies = makeSendDependencies()
      const {commitPendingProposals, encryptMlsMessage} = dependencies.coreCryptoService

      await createManager(dependencies).sendMessage(TextMessage.create({conversationId, text: 'hello'}))

      expect(commitPendingProposals).toHaveBeenCalledExactlyOnceWith('mls-group-id')
      expect(commitPendingProposals.mock.invocationCallOrder[0]!).toBeLessThan(
        encryptMlsMessage.mock.invocationCallOrder[0]!
      )
    })

    it('re-syncs and retries the commit once, then encrypts with the current group id', async () => {
      const dependencies = {
        ...makeSendDependencies(),
        mlsFallbackStrategy: {verifyConversationOutOfSync: vi.fn().mockResolvedValue(undefined)}
      }
      const getConversationMLSGroupId = vi.fn().mockResolvedValue('new-group-id')
      Object.assign(dependencies.conversationService, {getConversationMLSGroupId})
      const {commitPendingProposals, encryptMlsMessage} = dependencies.coreCryptoService
      commitPendingProposals.mockRejectedValueOnce(new Error('stale'))

      await createManager(dependencies).sendMessage(TextMessage.create({conversationId, text: 'hello'}))

      expect(dependencies.mlsFallbackStrategy.verifyConversationOutOfSync).toHaveBeenCalledExactlyOnceWith(
        'mls-group-id',
        conversationId
      )
      expect(commitPendingProposals.mock.calls).toEqual([['mls-group-id'], ['new-group-id']])
      expect(encryptMlsMessage).toHaveBeenCalledExactlyOnceWith('new-group-id', expect.any(Uint8Array))
      expect(dependencies.mlsService.sendMessage).toHaveBeenCalledOnce()
    })

    it('throws without sending when the commit fails again after the re-sync', async () => {
      const dependencies = {
        ...makeSendDependencies(),
        mlsFallbackStrategy: {verifyConversationOutOfSync: vi.fn().mockResolvedValue(undefined)}
      }
      Object.assign(dependencies.conversationService, {
        getConversationMLSGroupId: vi.fn().mockResolvedValue('mls-group-id')
      })
      const error = new Error('still failing')
      dependencies.coreCryptoService.commitPendingProposals.mockRejectedValue(error)

      await expect(
        createManager(dependencies).sendMessage(TextMessage.create({conversationId, text: 'hello'}))
      ).rejects.toBe(error)

      expect(dependencies.coreCryptoService.commitPendingProposals).toHaveBeenCalledTimes(2)
      expect(dependencies.coreCryptoService.encryptMlsMessage).not.toHaveBeenCalled()
      expect(dependencies.mlsService.sendMessage).not.toHaveBeenCalled()
    })

    it('adds the app qualified id as sender before serializing outgoing messages', async () => {
      const dependencies = makeSendDependencies()
      const manager = createManager(dependencies)
      const serializerSpy = vi
        .spyOn(ProtobufSerializer, 'toGenericMessageByteArray')
        .mockReturnValue(new Uint8Array([1, 2, 3]))
      const message = TextMessage.create({conversationId, text: 'hello'})

      await manager.sendMessage(message)

      expect(serializerSpy).toHaveBeenCalledWith(expect.objectContaining({sender: appQualifiedId}))
      expect(dependencies.appProperties.getApplicationQualifiedId).toHaveBeenCalledOnce()
    })

    it('keeps an explicitly provided sender', async () => {
      const dependencies = makeSendDependencies()
      const manager = createManager(dependencies)
      const serializerSpy = vi
        .spyOn(ProtobufSerializer, 'toGenericMessageByteArray')
        .mockReturnValue(new Uint8Array([1, 2, 3]))
      const explicitSender = new QualifiedId('sender-id', 'wire.com')
      const message = TextMessage.create({conversationId, text: 'hello', senderId: explicitSender})

      await manager.sendMessage(message)

      expect(serializerSpy).toHaveBeenCalledWith(expect.objectContaining({sender: explicitSender}))
      expect(dependencies.appProperties.getApplicationQualifiedId).not.toHaveBeenCalled()
    })

    it('adds the app qualified id as sender for message types that omit sender in the model layer', async () => {
      const dependencies = makeSendDependencies()
      const manager = createManager(dependencies)
      const serializerSpy = vi
        .spyOn(ProtobufSerializer, 'toGenericMessageByteArray')
        .mockReturnValue(new Uint8Array([1, 2, 3]))
      const message = Ping.create({conversationId})

      await manager.sendMessage(message)

      expect(serializerSpy).toHaveBeenCalledWith(expect.objectContaining({sender: appQualifiedId}))
      expect(dependencies.appProperties.getApplicationQualifiedId).toHaveBeenCalledOnce()
    })

    it('sends the message unchanged when the conversation has no message timer', async () => {
      const dependencies = makeSendDependencies() // messageTimer: null
      const manager = createManager(dependencies)
      const serializerSpy = vi
        .spyOn(ProtobufSerializer, 'toGenericMessageByteArray')
        .mockReturnValue(new Uint8Array([1, 2, 3]))
      const message = TextMessage.create({conversationId, text: 'hello'})

      await manager.sendMessage(message)

      expect(serializerSpy).toHaveBeenCalledWith(expect.objectContaining({expiresAfterMillis: null}))
    })

    it('overrides expiresAfterMillis with the conversation message timer for an ephemeral type', async () => {
      const dependencies = makeSendDependencies()
      dependencies.conversationService.getConversationById = vi.fn().mockResolvedValue({
        id: 'conversation-id',
        domain: 'wire.com',
        name: null,
        teamId: null,
        mlsGroupId: 'mls-group-id',
        creationDate: null,
        type: 0,
        messageTimer: 30000
      })
      const manager = createManager(dependencies)
      const serializerSpy = vi
        .spyOn(ProtobufSerializer, 'toGenericMessageByteArray')
        .mockReturnValue(new Uint8Array([1, 2, 3]))
      const message = TextMessage.create({conversationId, text: 'hello', expiresAfterMillis: 5000})

      await manager.sendMessage(message)

      expect(serializerSpy).toHaveBeenCalledWith(expect.objectContaining({expiresAfterMillis: 30000}))
    })

    it('overrides expiresAfterMillis for Ping, an ephemeral type with no timer of its own', async () => {
      const dependencies = makeSendDependencies()
      dependencies.conversationService.getConversationById = vi.fn().mockResolvedValue({
        id: 'conversation-id',
        domain: 'wire.com',
        name: null,
        teamId: null,
        mlsGroupId: 'mls-group-id',
        creationDate: null,
        type: 0,
        messageTimer: 15000
      })
      const manager = createManager(dependencies)
      const serializerSpy = vi
        .spyOn(ProtobufSerializer, 'toGenericMessageByteArray')
        .mockReturnValue(new Uint8Array([1, 2, 3]))
      const message = Ping.create({conversationId})

      await manager.sendMessage(message)

      expect(serializerSpy).toHaveBeenCalledWith(expect.objectContaining({expiresAfterMillis: 15000}))
    })
  })

  it('passes asset expiration to the sent asset message', async () => {
    const remoteData = {
      otrKey: new Uint8Array([1, 2, 3]),
      sha256: new Uint8Array([4, 5, 6]),
      assetId: 'asset-id',
      assetToken: 'asset-token',
      assetDomain: 'assets.wire.com'
    }
    const assetsTransferService = {
      uploadAssetForSending: vi.fn().mockResolvedValue(remoteData)
    }
    const manager = createManager({assetsTransferService})
    const sendMessage = vi.spyOn(manager, 'sendMessage').mockResolvedValue('sent-message-id')

    const result = await manager.sendAsset(
      conversationId,
      {
        data: new Uint8Array([7, 8, 9]),
        name: 'image.png',
        mimeType: 'image/png'
      },
      5000
    )

    expect(result).toBe('sent-message-id')
    expect(assetsTransferService.uploadAssetForSending).toHaveBeenCalledWith(new Uint8Array([7, 8, 9]))
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(sendMessage.mock.calls[0]![0]).toMatchObject({
      type: 'asset',
      conversationId,
      mimeType: 'image/png',
      name: 'image.png',
      sizeInBytes: 3,
      remoteData,
      expiresAfterMillis: 5000
    })
  })

  describe('getUsers', () => {
    it('delegates to userService.getUsers and returns results', async () => {
      const userIds = [new QualifiedId('user-1', 'wire.com'), new QualifiedId('user-2', 'wire.com')]
      const mockUsers: WireUser[] = [
        {id: userIds[0]!, name: 'Alice', handle: 'alice', deleted: false},
        {id: userIds[1]!, name: 'Bob', handle: 'bob', deleted: false}
      ]
      const userService = {
        getUsers: vi.fn().mockResolvedValue(mockUsers)
      }
      const manager = createManager({userService})

      const result = await manager.getUsers(userIds)

      expect(result).toEqual(mockUsers)
      expect(userService.getUsers).toHaveBeenCalledWith(userIds)
    })

    it('returns an empty array when no users are found', async () => {
      const userService = {
        getUsers: vi.fn().mockResolvedValue([])
      }
      const manager = createManager({userService})

      const result = await manager.getUsers([new QualifiedId('user-1', 'wire.com')])

      expect(result).toEqual([])
    })

    it('propagates errors from userService.getUsers', async () => {
      const userService = {
        getUsers: vi.fn().mockRejectedValue(new Error('fetch-failed'))
      }
      const manager = createManager({userService})

      await expect(manager.getUsers([new QualifiedId('user-1', 'wire.com')])).rejects.toThrow('fetch-failed')
    })
  })

  describe('searchUsers', () => {
    it('delegates to userService and returns results', async () => {
      const mockUsers: WireUser[] = [
        {id: new QualifiedId('user-1', 'wire.com'), name: 'Alice', handle: 'alice', deleted: false},
        {id: new QualifiedId('user-2', 'wire.com'), name: 'Bob', handle: 'bob', deleted: false}
      ]
      const userService = {
        searchUsers: vi.fn().mockResolvedValue(mockUsers)
      }
      const manager = createManager({userService})

      const result = await manager.searchUsers('ali', 'wire.com', 10)

      expect(result).toEqual(mockUsers)
      expect(userService.searchUsers).toHaveBeenCalledWith('ali', 'wire.com', 10)
    })

    it('passes undefined numberOfResults when omitted', async () => {
      const userService = {
        searchUsers: vi.fn().mockResolvedValue([])
      }
      const manager = createManager({userService})

      await manager.searchUsers('ali', 'wire.com')

      expect(userService.searchUsers).toHaveBeenCalledWith('ali', 'wire.com', undefined)
    })

    it('returns an empty array when no users match', async () => {
      const userService = {
        searchUsers: vi.fn().mockResolvedValue([])
      }
      const manager = createManager({userService})

      const result = await manager.searchUsers('nonexistent', 'wire.com', 5)

      expect(result).toEqual([])
    })
  })

  describe('createGroupConversation', () => {
    it('delegates to conversationService.createGroup and returns the conversation id', async () => {
      const userIds = [new QualifiedId('user-1', 'wire.com'), new QualifiedId('user-2', 'wire.com')]
      const createdConversationId = new QualifiedId('new-conversation-id', 'wire.com')
      const conversationService = {
        createGroup: vi.fn().mockResolvedValue(createdConversationId)
      }
      const manager = createManager({conversationService})

      const result = await manager.createGroupConversation('Test Group', userIds)

      expect(conversationService.createGroup).toHaveBeenCalledWith('Test Group', userIds)
      expect(result).toBe(createdConversationId)
    })

    it('propagates errors from conversationService.createGroup', async () => {
      const conversationService = {
        createGroup: vi.fn().mockRejectedValue(new Error('create-group-failed'))
      }
      const manager = createManager({conversationService})

      await expect(manager.createGroupConversation('Test Group', [])).rejects.toThrow('create-group-failed')
    })
  })

  describe('createChannelConversation', () => {
    it('delegates to conversationService.createChannel and returns the conversation id', async () => {
      const userIds = [new QualifiedId('user-1', 'wire.com'), new QualifiedId('user-2', 'wire.com')]
      const createdConversationId = new QualifiedId('new-channel-id', 'wire.com')
      const conversationService = {
        createChannel: vi.fn().mockResolvedValue(createdConversationId)
      }
      const manager = createManager({conversationService})

      const result = await manager.createChannelConversation('Test Channel', userIds)

      expect(conversationService.createChannel).toHaveBeenCalledWith('Test Channel', userIds)
      expect(result).toBe(createdConversationId)
    })

    it('propagates errors from conversationService.createChannel', async () => {
      const conversationService = {
        createChannel: vi.fn().mockRejectedValue(new Error('create-channel-failed'))
      }
      const manager = createManager({conversationService})

      await expect(manager.createChannelConversation('Test Channel', [])).rejects.toThrow('create-channel-failed')
    })
  })
})
