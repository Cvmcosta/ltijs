import crypto from 'node:crypto'
import {
  AGS_LINEITEM_READONLY_SCOPE,
  AGS_LINEITEM_SCOPE,
  AGS_RESULT_READONLY_SCOPE,
  AGS_SCORE_SCOPE,
} from '#shared/lti-scopes.constants'
import { MissingOrInvalidResourceLinkIdError } from '#shared/errors'
import { Grading } from '#services/grading/grading.service'
import { AccessTokenManager } from '#services/access-token-manager/access-token-manager.service'
import { FetchRequestHandler } from '#services/request-handler/fetch/fetch-request-handler.service'
import { buildMockDatabaseManager } from '#utils/tests/mock-database-manager'
import { buildMockFetchResponse } from '#utils/tests/mock-fetch-response'
import type { MockFetchResponseOptions } from '#utils/tests/mock-fetch-response'
import { expectValidationErrorOnField } from '#utils/tests/expect-validation-error'
import { IdTokenClaim, LtiMessageType } from '#services/launch/id-token.constants'
import { IdTokenValidationMethod } from '#services/platform-manager/platform-manager.constants'
import { LTI_VERSION } from '#services/oidc/oidc.constants'
import { buildIdToken } from '#services/launch/id-token.serializer'
import type { Platform } from '#services/platform-manager/platform-manager.types'
import type { Logger } from '#services/logger/logger.types'
import type { IdTokenRecord } from '#services/database-manager/database-manager.types'
import type { LaunchContext } from '#services/launch/launch-context.service'
import type { LineItem, Score } from '#services/grading/grading.types'

const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
})

const requestHandler = new FetchRequestHandler()
const logger: Logger = { debug: jest.fn(), warn: jest.fn(), error: jest.fn() }

type RouteResponse = MockFetchResponseOptions | ((url: string) => MockFetchResponseOptions)

// Routes by URL (ignoring any query string and HTTP method), mirroring
// axios-mock-adapter's own per-URL matching.
const mockFetchRoutes = (routes: Partial<Record<string, RouteResponse>>): jest.SpiedFunction<typeof fetch> =>
  jest.spyOn(global, 'fetch').mockImplementation(async input => {
    const url = input as string
    const [baseUrl] = url.split('?')
    const route = routes[baseUrl]
    if (route === undefined) throw new Error(`Unexpected fetch call to ${url}`)
    return buildMockFetchResponse(typeof route === 'function' ? route(url) : route)
  })

const buildLinkHeader = (rels: Partial<Record<'next' | 'prev' | 'first' | 'last', string>>): string =>
  Object.entries(rels)
    .map(([rel, url]) => `<${url}>; rel="${rel}"`)
    .join(', ')

afterEach(() => {
  jest.restoreAllMocks()
})

const TOKEN_URL = 'http://localhost/moodle/AccessTokenUrl'
const tokenResponse = { token_type: 'Bearer', access_token: 'abc123', expires_in: 3600 }

const basePlatform: Platform = {
  id: 'kid-1',
  url: 'http://localhost/moodle',
  clientId: 'ClientId1',
  name: 'Moodle',
  authenticationEndpoint: 'http://localhost/moodle/auth',
  accessTokenEndpoint: TOKEN_URL,
  accesstokenEndpoint: TOKEN_URL,
  authorizationServer: TOKEN_URL,
  idTokenValidation: { method: IdTokenValidationMethod.RsaKey, key: 'unused-in-this-flow' },
  authConfig: { method: IdTokenValidationMethod.RsaKey, key: 'unused-in-this-flow' },
  active: true,
  keys: { public: 'unused-in-this-flow', private: privateKey },
  publicKey: 'unused-in-this-flow',
  privateKey,
}

const baseIdToken: IdTokenRecord = {
  id: 'record-1',
  iss: 'http://localhost/moodle',
  sub: 'user-1',
  [IdTokenClaim.ClientId]: 'ClientId1',
  [IdTokenClaim.PlatformId]: 'kid-1',
  [IdTokenClaim.DeploymentId]: 'deployment-1',
  [IdTokenClaim.MessageType]: LtiMessageType.ResourceLinkRequest,
  [IdTokenClaim.Version]: LTI_VERSION,
  [IdTokenClaim.Roles]: ['Learner'],
  [IdTokenClaim.TargetLinkUri]: 'https://tool.example.com/launch',
  [IdTokenClaim.Endpoint]: { lineitems: 'http://localhost/moodle/lineitems' },
  [IdTokenClaim.ResourceLink]: { id: '5' },
}

// `idToken` is a getter, computed lazily, rather than eagerly at construction like the real
// `LaunchContext` does, so that tests asserting a raw claim is read a specific number of times
// aren't thrown off by an extra read from building this fake itself.
const buildLaunchContext = (platform: Platform, rawIdToken: IdTokenRecord): LaunchContext =>
  ({
    platform,
    rawIdToken,
    get idToken() {
      return buildIdToken(rawIdToken)
    },
  }) as unknown as LaunchContext

const buildService = (platform: Platform = basePlatform, idToken: IdTokenRecord = baseIdToken): Grading => {
  const accessTokenManager = new AccessTokenManager(buildMockDatabaseManager(), requestHandler, logger)
  return new Grading(buildLaunchContext(platform, idToken), accessTokenManager, requestHandler, logger)
}

const lineItem = { id: 'http://localhost/moodle/lineitems/1', label: 'Activity', scoreMaximum: 100 }

describe('Grading.isAvailable()', () => {
  it('returns true when the idToken declares an AGS endpoint', () => {
    const grading = buildService()
    expect(grading.isAvailable()).toBe(true)
  })

  it('returns false when the idToken has no endpoint claim', () => {
    const grading = buildService(basePlatform, { ...baseIdToken, [IdTokenClaim.Endpoint]: undefined })
    expect(grading.isAvailable()).toBe(false)
  })
})

describe('Grading.getLineItems()', () => {
  it('returns line items from the platform context endpoint', async () => {
    mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': { body: [lineItem] },
    })
    const grading = buildService()

    const result = await grading.getLineItems()

    expect(result.lineItems).toEqual([lineItem])
  })

  it('requests from options.url directly when provided', async () => {
    mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/custom-lineitems': { body: [lineItem] },
    })
    const grading = buildService()

    const result = await grading.getLineItems({ url: 'http://localhost/moodle/custom-lineitems' })

    expect(result.lineItems).toEqual([lineItem])
  })

  it('filters the result by id when options.id is provided', async () => {
    const other = { id: 'http://localhost/moodle/lineitems/2', label: 'Other', scoreMaximum: 50 }
    mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': { body: [lineItem, other] },
    })
    const grading = buildService()

    const result = await grading.getLineItems({ id: lineItem.id })

    expect(result.lineItems).toEqual([lineItem])
  })

  it('filters the result by label when options.label is provided', async () => {
    const other = { id: 'http://localhost/moodle/lineitems/2', label: 'Other', scoreMaximum: 50 }
    mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': { body: [lineItem, other] },
    })
    const grading = buildService()

    const result = await grading.getLineItems({ label: 'Other' })

    expect(result.lineItems).toEqual([other])
  })

  it('re-slices to options.limit after client-side id/label filtering, without sending limit server-side', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': { body: [lineItem] },
    })
    const grading = buildService()

    const result = await grading.getLineItems({ label: 'Activity', limit: 1 })

    expect(result.lineItems).toEqual([lineItem])
    const lineItemsCall = fetchSpy.mock.calls.find(([url]) =>
      (url as string).startsWith('http://localhost/moodle/lineitems'),
    )
    expect(lineItemsCall?.[0]).toBe('http://localhost/moodle/lineitems')
  })

  it('also skips the server-side limit param when filtering by id, not just label', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': { body: [lineItem] },
    })
    const grading = buildService()

    const result = await grading.getLineItems({ id: lineItem.id, limit: 1 })

    expect(result.lineItems).toEqual([lineItem])
    const lineItemsCall = fetchSpy.mock.calls.find(([url]) =>
      (url as string).startsWith('http://localhost/moodle/lineitems'),
    )
    expect(lineItemsCall?.[0]).toBe('http://localhost/moodle/lineitems')
  })

  it('adds resourceLinkId/resourceId/tag/limit query params when no id/label filter is active', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': { body: [lineItem] },
    })
    const grading = buildService()

    await grading.getLineItems({ resourceLinkId: true, resourceId: 'resource-1', tag: 'tag-1', limit: 5 })

    const lineItemsCall = fetchSpy.mock.calls.find(([url]) =>
      (url as string).startsWith('http://localhost/moodle/lineitems'),
    )
    expect(lineItemsCall?.[0]).toBe(
      'http://localhost/moodle/lineitems?resource_link_id=5&limit=5&tag=tag-1&resource_id=resource-1',
    )
  })

  it('populates next/prev/first/last from the Link response header', async () => {
    mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': {
        body: [lineItem],
        headers: {
          link: buildLinkHeader({
            next: 'http://localhost/moodle/lineitems?page=2',
            prev: 'http://localhost/moodle/lineitems?page=0',
            first: 'http://localhost/moodle/lineitems?page=1',
            last: 'http://localhost/moodle/lineitems?page=9',
          }),
        },
      },
    })
    const grading = buildService()

    const result = await grading.getLineItems()

    expect(result).toMatchObject({
      next: 'http://localhost/moodle/lineitems?page=2',
      prev: 'http://localhost/moodle/lineitems?page=0',
      first: 'http://localhost/moodle/lineitems?page=1',
      last: 'http://localhost/moodle/lineitems?page=9',
    })
  })

  it('throws ASSIGNMENT_AND_GRADES_NOT_AVAILABLE when the idToken has no endpoint claim and no options.url', async () => {
    const grading = buildService(basePlatform, { ...baseIdToken, [IdTokenClaim.Endpoint]: undefined })
    await expect(grading.getLineItems()).rejects.toThrow('ASSIGNMENT_AND_GRADES_NOT_AVAILABLE')
  })

  it('throws MISSING_LINEITEMS_ENDPOINT when the endpoint claim is present but lacks a lineitems url', async () => {
    const grading = buildService(basePlatform, { ...baseIdToken, [IdTokenClaim.Endpoint]: { scope: [] } })
    await expect(grading.getLineItems()).rejects.toThrow('MISSING_LINEITEMS_ENDPOINT')
  })

  it('throws MISSING_OR_INVALID_RESOURCE_LINK_ID when resourceLinkId is true but the idToken has no resource link claim', async () => {
    const grading = buildService(basePlatform, { ...baseIdToken, [IdTokenClaim.ResourceLink]: undefined })
    await expect(grading.getLineItems({ resourceLinkId: true })).rejects.toThrow('MISSING_OR_INVALID_RESOURCE_LINK_ID')
  })

  it('throws the shared MissingOrInvalidResourceLinkIdError, the same class NamesAndRoles throws, not a duplicate', async () => {
    const grading = buildService(basePlatform, { ...baseIdToken, [IdTokenClaim.ResourceLink]: undefined })
    await expect(grading.getLineItems({ resourceLinkId: true })).rejects.toBeInstanceOf(
      MissingOrInvalidResourceLinkIdError,
    )
  })

  it('requests the lineitem scope when the platform only announces lineitem without lineitem.readonly', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': { body: [lineItem] },
    })
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_LINEITEM_SCOPE],
      },
    })

    const result = await grading.getLineItems()

    expect(result.lineItems).toEqual([lineItem])
    const tokenCall = fetchSpy.mock.calls.find(([url]) => url === TOKEN_URL)
    const body = tokenCall?.[1]?.body as URLSearchParams
    expect(body.get('scope')).toBe(AGS_LINEITEM_SCOPE)
  })

  it('requests the lineitem.readonly scope when the platform only announces lineitem.readonly', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': { body: [lineItem] },
    })
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_LINEITEM_READONLY_SCOPE],
      },
    })

    await grading.getLineItems()

    const tokenCall = fetchSpy.mock.calls.find(([url]) => url === TOKEN_URL)
    const body = tokenCall?.[1]?.body as URLSearchParams
    expect(body.get('scope')).toBe(AGS_LINEITEM_READONLY_SCOPE)
  })

  it('prefers the lineitem.readonly scope when the platform announces both lineitem and lineitem.readonly', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': { body: [lineItem] },
    })
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_LINEITEM_SCOPE, AGS_LINEITEM_READONLY_SCOPE],
      },
    })

    await grading.getLineItems()

    const tokenCall = fetchSpy.mock.calls.find(([url]) => url === TOKEN_URL)
    const body = tokenCall?.[1]?.body as URLSearchParams
    expect(body.get('scope')).toBe(AGS_LINEITEM_READONLY_SCOPE)
  })

  it('throws MISSING_LINEITEM_SCOPE when the platform announces scopes without lineitem or lineitem.readonly', async () => {
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_SCORE_SCOPE],
      },
    })

    await expect(grading.getLineItems()).rejects.toThrow('MISSING_LINEITEM_SCOPE')
  })
})

describe('Grading.createLineItem()', () => {
  it('throws ASSIGNMENT_AND_GRADES_NOT_AVAILABLE when the idToken has no endpoint claim', async () => {
    const grading = buildService(basePlatform, { ...baseIdToken, [IdTokenClaim.Endpoint]: undefined })
    await expect(grading.createLineItem(lineItem)).rejects.toThrow('ASSIGNMENT_AND_GRADES_NOT_AVAILABLE')
  })

  it('throws a ValidationError when no lineItem is provided', async () => {
    const grading = buildService()
    await expectValidationErrorOnField(grading.createLineItem(undefined as unknown as LineItem), '(root)')
  })

  it('posts the line item and returns the created resource', async () => {
    const created = { ...lineItem, id: 'http://localhost/moodle/lineitems/new' }
    mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': { status: 201, statusText: 'Created', body: created },
    })
    const grading = buildService()

    const result = await grading.createLineItem(lineItem)

    expect(result).toEqual(created)
  })

  it('sets resourceLinkId on the posted body when options.resourceLinkId is true', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems': { status: 201, statusText: 'Created', body: lineItem },
    })
    const grading = buildService()

    await grading.createLineItem(lineItem, { resourceLinkId: true })

    const lineItemsCall = fetchSpy.mock.calls.find(([url]) =>
      (url as string).startsWith('http://localhost/moodle/lineitems'),
    )
    const body = JSON.parse(lineItemsCall?.[1]?.body as string) as Record<string, unknown>
    expect(body.resourceLinkId).toBe('5')
  })
})

describe('Grading.getLineItemById()', () => {
  it('throws ASSIGNMENT_AND_GRADES_NOT_AVAILABLE when the idToken has no endpoint claim', async () => {
    const grading = buildService(basePlatform, { ...baseIdToken, [IdTokenClaim.Endpoint]: undefined })
    await expect(grading.getLineItemById(lineItem.id)).rejects.toThrow('ASSIGNMENT_AND_GRADES_NOT_AVAILABLE')
  })

  it('throws a ValidationError when no lineItemId is provided', async () => {
    const grading = buildService()
    await expectValidationErrorOnField(grading.getLineItemById(undefined as unknown as string), '(root)')
  })

  it('throws a ValidationError when lineItemId is an empty string', async () => {
    const grading = buildService()
    await expectValidationErrorOnField(grading.getLineItemById(''), '(root)')
  })

  it('returns the requested line item', async () => {
    mockFetchRoutes({ [TOKEN_URL]: { body: tokenResponse }, [lineItem.id]: { body: lineItem } })
    const grading = buildService()

    await expect(grading.getLineItemById(lineItem.id)).resolves.toEqual(lineItem)
  })

  it('requests the lineitem scope when the platform only announces lineitem without lineitem.readonly', async () => {
    const fetchSpy = mockFetchRoutes({ [TOKEN_URL]: { body: tokenResponse }, [lineItem.id]: { body: lineItem } })
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_LINEITEM_SCOPE],
      },
    })

    await expect(grading.getLineItemById(lineItem.id)).resolves.toEqual(lineItem)
    const tokenCall = fetchSpy.mock.calls.find(([url]) => url === TOKEN_URL)
    const body = tokenCall?.[1]?.body as URLSearchParams
    expect(body.get('scope')).toBe(AGS_LINEITEM_SCOPE)
  })

  it('requests the lineitem.readonly scope when the platform only announces lineitem.readonly', async () => {
    const fetchSpy = mockFetchRoutes({ [TOKEN_URL]: { body: tokenResponse }, [lineItem.id]: { body: lineItem } })
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_LINEITEM_READONLY_SCOPE],
      },
    })

    await grading.getLineItemById(lineItem.id)

    const tokenCall = fetchSpy.mock.calls.find(([url]) => url === TOKEN_URL)
    const body = tokenCall?.[1]?.body as URLSearchParams
    expect(body.get('scope')).toBe(AGS_LINEITEM_READONLY_SCOPE)
  })

  it('prefers the lineitem.readonly scope when the platform announces both lineitem and lineitem.readonly', async () => {
    const fetchSpy = mockFetchRoutes({ [TOKEN_URL]: { body: tokenResponse }, [lineItem.id]: { body: lineItem } })
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_LINEITEM_SCOPE, AGS_LINEITEM_READONLY_SCOPE],
      },
    })

    await grading.getLineItemById(lineItem.id)

    const tokenCall = fetchSpy.mock.calls.find(([url]) => url === TOKEN_URL)
    const body = tokenCall?.[1]?.body as URLSearchParams
    expect(body.get('scope')).toBe(AGS_LINEITEM_READONLY_SCOPE)
  })

  it('throws MISSING_LINEITEM_SCOPE when the platform announces scopes without lineitem or lineitem.readonly', async () => {
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_SCORE_SCOPE],
      },
    })

    await expect(grading.getLineItemById(lineItem.id)).rejects.toThrow('MISSING_LINEITEM_SCOPE')
  })
})

describe('Grading.updateLineItemById()', () => {
  it('throws ASSIGNMENT_AND_GRADES_NOT_AVAILABLE when the idToken has no endpoint claim', async () => {
    const grading = buildService(basePlatform, { ...baseIdToken, [IdTokenClaim.Endpoint]: undefined })
    await expect(grading.updateLineItemById(lineItem.id, lineItem)).rejects.toThrow(
      'ASSIGNMENT_AND_GRADES_NOT_AVAILABLE',
    )
  })

  it('throws a ValidationError when no lineItemId is provided', async () => {
    const grading = buildService()
    await expectValidationErrorOnField(grading.updateLineItemById(undefined as unknown as string, lineItem), '(root)')
  })

  it('throws a ValidationError when no lineItem is provided', async () => {
    const grading = buildService()
    await expectValidationErrorOnField(
      grading.updateLineItemById(lineItem.id, undefined as unknown as LineItem),
      '(root)',
    )
  })

  it('puts the updated line item and returns it', async () => {
    const updated = { ...lineItem, label: 'Renamed' }
    mockFetchRoutes({ [TOKEN_URL]: { body: tokenResponse }, [lineItem.id]: { body: updated } })
    const grading = buildService()

    await expect(grading.updateLineItemById(lineItem.id, updated)).resolves.toEqual(updated)
  })
})

describe('Grading.deleteLineItemById()', () => {
  it('throws ASSIGNMENT_AND_GRADES_NOT_AVAILABLE when the idToken has no endpoint claim', async () => {
    const grading = buildService(basePlatform, { ...baseIdToken, [IdTokenClaim.Endpoint]: undefined })
    await expect(grading.deleteLineItemById(lineItem.id)).rejects.toThrow('ASSIGNMENT_AND_GRADES_NOT_AVAILABLE')
  })

  it('throws a ValidationError when no lineItemId is provided', async () => {
    const grading = buildService()
    await expectValidationErrorOnField(grading.deleteLineItemById(undefined as unknown as string), '(root)')
  })

  it('deletes the line item and resolves true', async () => {
    mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [lineItem.id]: { status: 204, statusText: 'No Content' },
    })
    const grading = buildService()

    await expect(grading.deleteLineItemById(lineItem.id)).resolves.toBe(true)
  })
})

describe('Grading.submitScore()', () => {
  it('throws ASSIGNMENT_AND_GRADES_NOT_AVAILABLE when the idToken has no endpoint claim', async () => {
    const grading = buildService(basePlatform, { ...baseIdToken, [IdTokenClaim.Endpoint]: undefined })
    await expect(grading.submitScore(lineItem.id, { scoreGiven: 10 })).rejects.toThrow(
      'ASSIGNMENT_AND_GRADES_NOT_AVAILABLE',
    )
  })

  it('throws a ValidationError when no lineItemId is provided', async () => {
    const grading = buildService()
    await expectValidationErrorOnField(
      grading.submitScore(undefined as unknown as string, { scoreGiven: 10 }),
      '(root)',
    )
  })

  it('throws a ValidationError when no score is provided', async () => {
    const grading = buildService()
    await expectValidationErrorOnField(grading.submitScore(lineItem.id, undefined as unknown as Score), '(root)')
  })

  it('posts the score, defaulting userId to the idToken user', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [`${lineItem.id}/scores`]: { body: {} },
    })
    const grading = buildService()

    await grading.submitScore(lineItem.id, { scoreGiven: 10, scoreMaximum: 10 })

    const scoresCall = fetchSpy.mock.calls.find(([url]) => (url as string) === `${lineItem.id}/scores`)
    const body = JSON.parse(scoresCall?.[1]?.body as string) as Record<string, unknown>
    expect(body.userId).toBe('user-1')
  })

  it('defaults timestamp to the current time when not provided', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [`${lineItem.id}/scores`]: { body: {} },
    })
    const grading = buildService()
    const before = Date.now()

    await grading.submitScore(lineItem.id, { scoreGiven: 10, scoreMaximum: 10 })

    const scoresCall = fetchSpy.mock.calls.find(([url]) => (url as string) === `${lineItem.id}/scores`)
    const body = JSON.parse(scoresCall?.[1]?.body as string) as Record<string, unknown>
    const timestampMs = Date.parse(body.timestamp as string)
    expect(timestampMs).toBeGreaterThanOrEqual(before)
    expect(timestampMs).toBeLessThanOrEqual(Date.now())
  })

  it('respects a caller-provided timestamp instead of defaulting it', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [`${lineItem.id}/scores`]: { body: {} },
    })
    const grading = buildService()

    await grading.submitScore(lineItem.id, {
      scoreGiven: 10,
      scoreMaximum: 10,
      timestamp: '2020-01-01T00:00:00.000Z',
    })

    const scoresCall = fetchSpy.mock.calls.find(([url]) => (url as string) === `${lineItem.id}/scores`)
    const body = JSON.parse(scoresCall?.[1]?.body as string) as Record<string, unknown>
    expect(body.timestamp).toBe('2020-01-01T00:00:00.000Z')
  })

  it('backfills scoreMaximum from the line item when scoreGiven is provided without it', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [lineItem.id]: { body: lineItem },
      [`${lineItem.id}/scores`]: { body: {} },
    })
    const grading = buildService()

    const result = await grading.submitScore(lineItem.id, { scoreGiven: 10 })

    expect(result.scoreMaximum).toBe(100)
    expect(fetchSpy.mock.calls.some(([url]) => url === lineItem.id)).toBe(true)
  })

  // Regression test: a naive implementation fetches a read-only-scoped token for the line item lookup,
  // then a second, separately-scoped token for the score POST, two token-endpoint round trips where a
  // single token scoped to both is enough, as legacy does.
  it('requests a single combined-scope token when backfilling scoreMaximum', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [lineItem.id]: { body: lineItem },
      [`${lineItem.id}/scores`]: { body: {} },
    })
    const grading = buildService()

    await grading.submitScore(lineItem.id, { scoreGiven: 10 })

    const tokenCalls = fetchSpy.mock.calls.filter(([url]) => url === TOKEN_URL)
    expect(tokenCalls).toHaveLength(1)
    const body = tokenCalls[0][1]?.body as URLSearchParams
    expect(body.get('scope')).toBe(
      'https://purl.imsglobal.org/spec/lti-ags/scope/score https://purl.imsglobal.org/spec/lti-ags/scope/lineitem.readonly',
    )
  })

  it('uses the lineitem scope when backfilling scoreMaximum and the platform only announces lineitem', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [lineItem.id]: { body: lineItem },
      [`${lineItem.id}/scores`]: { body: {} },
    })
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_SCORE_SCOPE, AGS_LINEITEM_SCOPE],
      },
    })

    await grading.submitScore(lineItem.id, { scoreGiven: 10 })

    const tokenCalls = fetchSpy.mock.calls.filter(([url]) => url === TOKEN_URL)
    expect(tokenCalls).toHaveLength(1)
    const body = tokenCalls[0][1]?.body as URLSearchParams
    expect(body.get('scope')).toBe(`${AGS_SCORE_SCOPE} ${AGS_LINEITEM_SCOPE}`)
  })

  it('throws MISSING_LINEITEM_SCOPE when backfilling scoreMaximum and the platform announces neither lineitem scope', async () => {
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_SCORE_SCOPE],
      },
    })

    await expect(grading.submitScore(lineItem.id, { scoreGiven: 10 })).rejects.toThrow('MISSING_LINEITEM_SCOPE')
  })

  it('backfills scoreMaximum when scoreGiven is exactly 0 (not just truthy)', async () => {
    mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [lineItem.id]: { body: lineItem },
      [`${lineItem.id}/scores`]: { body: {} },
    })
    const grading = buildService()

    const result = await grading.submitScore(lineItem.id, { scoreGiven: 0 })

    expect(result.scoreMaximum).toBe(100)
  })

  // Real-world regression: some platforms (e.g. Moodle) return a line item URL that already carries
  // its own query string. Appending "/scores" by naive string concatenation used to land it after the
  // query string instead of before it (`.../lineitem?type_id=5/scores`), which the platform can't route.
  it('inserts /scores before an existing query string on the line item URL, not after it', async () => {
    const lineItemIdWithQuery = 'http://localhost/moodle/lineitems/1?type_id=5'
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems/1/scores': { body: {} },
    })
    const grading = buildService()

    await grading.submitScore(lineItemIdWithQuery, { scoreGiven: 10, scoreMaximum: 10 })

    const scoresCall = fetchSpy.mock.calls.find(([url]) =>
      (url as string).startsWith('http://localhost/moodle/lineitems/1/scores'),
    )
    expect(scoresCall?.[0]).toBe('http://localhost/moodle/lineitems/1/scores?type_id=5')
  })
})

describe('Grading.getScores()', () => {
  it('throws ASSIGNMENT_AND_GRADES_NOT_AVAILABLE when the idToken has no endpoint claim', async () => {
    const grading = buildService(basePlatform, { ...baseIdToken, [IdTokenClaim.Endpoint]: undefined })
    await expect(grading.getScores(lineItem.id)).rejects.toThrow('ASSIGNMENT_AND_GRADES_NOT_AVAILABLE')
  })

  it('throws a ValidationError when no lineItemId is provided', async () => {
    const grading = buildService()
    await expectValidationErrorOnField(grading.getScores(undefined as unknown as string), '(root)')
  })

  it('returns the scores array for a line item', async () => {
    mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [`${lineItem.id}/results`]: { body: [{ userId: 'user-1', resultScore: 10 }] },
    })
    const grading = buildService()

    const result = await grading.getScores(lineItem.id)

    expect(result.scores).toEqual([{ userId: 'user-1', resultScore: 10 }])
  })

  it('adds userId/limit query params when provided', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [`${lineItem.id}/results`]: { body: [] },
    })
    const grading = buildService()

    await grading.getScores(lineItem.id, { userId: 'user-1', limit: 2 })

    const resultsCall = fetchSpy.mock.calls.find(([url]) => (url as string).startsWith(`${lineItem.id}/results`))
    expect(resultsCall?.[0]).toBe(`${lineItem.id}/results?user_id=user-1&limit=2`)
  })

  it('requests from options.url directly when provided', async () => {
    mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/custom-results': { body: [{ userId: 'user-1', resultScore: 10 }] },
    })
    const grading = buildService()

    const result = await grading.getScores(lineItem.id, { url: 'http://localhost/moodle/custom-results' })

    expect(result.scores).toEqual([{ userId: 'user-1', resultScore: 10 }])
  })

  // Real-world regression: same "/results" landing after an existing query string, as with submitScore.
  it('inserts /results before an existing query string on the line item URL, and merges its own query params after', async () => {
    const lineItemIdWithQuery = 'http://localhost/moodle/lineitems/1?type_id=5'
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      'http://localhost/moodle/lineitems/1/results': { body: [] },
    })
    const grading = buildService()

    await grading.getScores(lineItemIdWithQuery, { userId: 'user-1', limit: 2 })

    const resultsCall = fetchSpy.mock.calls.find(([url]) =>
      (url as string).startsWith('http://localhost/moodle/lineitems/1/results'),
    )
    expect(resultsCall?.[0]).toBe('http://localhost/moodle/lineitems/1/results?type_id=5&user_id=user-1&limit=2')
  })

  it('uses the lineitem scope alongside result.readonly when the platform only announces lineitem', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [`${lineItem.id}/results`]: { body: [] },
    })
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_LINEITEM_SCOPE, AGS_RESULT_READONLY_SCOPE],
      },
    })

    await grading.getScores(lineItem.id)

    const tokenCall = fetchSpy.mock.calls.find(([url]) => url === TOKEN_URL)
    const body = tokenCall?.[1]?.body as URLSearchParams
    expect(body.get('scope')).toBe(`${AGS_LINEITEM_SCOPE} ${AGS_RESULT_READONLY_SCOPE}`)
  })

  it('requests only result.readonly when the platform announces neither lineitem scope', async () => {
    const fetchSpy = mockFetchRoutes({
      [TOKEN_URL]: { body: tokenResponse },
      [`${lineItem.id}/results`]: { body: [] },
    })
    const grading = buildService(basePlatform, {
      ...baseIdToken,
      [IdTokenClaim.Endpoint]: {
        lineitems: 'http://localhost/moodle/lineitems',
        scope: [AGS_RESULT_READONLY_SCOPE],
      },
    })

    await grading.getScores(lineItem.id)

    const tokenCall = fetchSpy.mock.calls.find(([url]) => url === TOKEN_URL)
    const body = tokenCall?.[1]?.body as URLSearchParams
    expect(body.get('scope')).toBe(AGS_RESULT_READONLY_SCOPE)
  })
})
