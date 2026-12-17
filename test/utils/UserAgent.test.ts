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

import {createRequire} from 'node:module'
import {describe, expect, it} from 'vitest'
import {InvalidParameterError} from '../../src/exception/WireException.js'
import {buildUserAgent} from '../../src/utils/UserAgent.js'

describe('buildUserAgent', () => {
  const {version} = createRequire(import.meta.url)('../../package.json')
  const expected = `WireAppsJsSdk/${version} (Node.js/${process.versions.node}; ${process.platform}; ${process.arch})`

  it('identifies the SDK version and runtime by default', () => {
    expect(buildUserAgent()).toBe(expected)
  })

  it('trims the application prefix and preserves internal spaces', () => {
    expect(buildUserAgent('  MyApp/1.0 (test client)  ')).toBe(`MyApp/1.0 (test client) ${expected}`)
  })

  it.each(['', '   ', 'App\r\nX-Test: value', 'App\0', 'é', 'a\tb', 'a\x7f', null, 123])(
    'rejects invalid user agent %j',
    (userAgent) => {
      expect(() => buildUserAgent(userAgent as string)).toThrow(InvalidParameterError)
    }
  )
})
