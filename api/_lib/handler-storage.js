import { currentSession } from './auth.js'
import { SESSION_COOKIE, fail, json, parseCookies, readBody } from './http.js'
import { assertObjectKey, presignDownload, presignUpload, storageConfigured } from './storage.js'

function badRequest(message) {
  return fail(message, 400)
}

export default async function storageHandler(event) {
  if (event.httpMethod !== 'POST') {
    return fail('Method not allowed.', 405)
  }

  if (!storageConfigured()) {
    return fail('Object storage is not configured.', 503)
  }

  let body
  try {
    body = await readBody(event)
  } catch {
    return badRequest('Invalid request body.')
  }

  const setupLogoUpload =
    body?.action === 'sign-upload' && body.kind === 'companies' && body.id === 'new'
  const session = setupLogoUpload
    ? null
    : await currentSession(parseCookies(event)[SESSION_COOKIE])
  if (!session && !setupLogoUpload) return fail('Authentication required.', 401)

  if (body?.action === 'sign-upload') {
    if (!body.kind || !body.id || !body.contentType) {
      return badRequest('Upload target is required.')
    }
    try {
      const result = await presignUpload({
        companyId: setupLogoUpload ? 'setup' : session.companyId,
        kind: body.kind,
        id: body.id,
        slot: body.slot,
        contentType: body.contentType,
      })
      return json(result, 201)
    } catch (error) {
      return fail(error.message || 'Upload could not be signed.', 400)
    }
  }

  if (body?.action === 'sign-download') {
    if (!body.key) return badRequest('Image key is required.')
    try {
      await assertObjectKey(body.key, session.companyId, {
        kind: body.kind,
        id: body.id,
      })
      const result = await presignDownload(body.key)
      return json(result)
    } catch (error) {
      return fail(error.message || 'Download could not be signed.', 400)
    }
  }

  return badRequest('Unknown storage action.')
}
