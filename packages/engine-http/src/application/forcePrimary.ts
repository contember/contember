import { IncomingMessage } from 'node:http'
import { isTruthyHeader } from '../utils/truthyHeader.js'

export const forcePrimaryHeader = 'x-contember-force-primary'

/** Honoured only when `contentApi.forcePrimaryHeader` is enabled, since every forced request loads the primaries. */
export const isForcePrimaryRequested = (request: IncomingMessage, enabled: boolean): boolean => enabled && isTruthyHeader(request, forcePrimaryHeader)
