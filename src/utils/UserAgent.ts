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

import {InvalidParameterError} from '../exception/WireException.js'
import {SDK_VERSION} from '../generated/version.mjs'

export function buildUserAgent(userAgent?: string): string {
  const sdk = `WireAppsJsSdk/${SDK_VERSION} (Node.js/${process.versions.node}; ${process.platform}; ${process.arch})`
  if (userAgent === undefined) return sdk

  if (typeof userAgent !== 'string' || !userAgent.trim() || /[^ -~]/.test(userAgent)) {
    throw new InvalidParameterError('userAgent must be a non-blank string of printable ASCII characters')
  }
  return `${userAgent.trim()} ${sdk}`
}
