const SIGNED_URL_CACHE = new Map()
const PENDING_URLS = new Map()

async function storageRequest(body) {
  const response = await fetch('/api/storage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(payload.error || 'The photo service could not complete the request.')
  }
  return payload
}

export async function uploadPhotoBlob(blob, { kind, id, slot, contentType }) {
  const signed = await storageRequest({
    action: 'sign-upload',
    kind,
    id,
    slot,
    contentType,
  })
  const response = await fetch(signed.uploadUrl, {
    method: signed.method || 'PUT',
    headers: signed.headers,
    body: blob,
  })
  if (!response.ok) {
    throw new Error('The photo could not be uploaded. Check the bucket CORS settings and try again.')
  }
  return signed.key
}

export function signedPhotoUrl(key) {
  if (!key) return Promise.resolve('')
  const cached = SIGNED_URL_CACHE.get(key)
  if (cached && cached.expiresAt > Date.now() + 30_000) return Promise.resolve(cached.url)
  if (PENDING_URLS.has(key)) return PENDING_URLS.get(key)
  const pending = storageRequest({ action: 'sign-download', key })
    .then((result) => {
      const lifetime = Math.max(60, Number(result.expiresIn) || 900) - 60
      SIGNED_URL_CACHE.set(key, { url: result.url, expiresAt: Date.now() + lifetime * 1000 })
      PENDING_URLS.delete(key)
      return result.url
    })
    .catch((error) => {
      PENDING_URLS.delete(key)
      throw error
    })
  PENDING_URLS.set(key, pending)
  return pending
}

export function photoPayload(photo) {
  const payload = {
    slot: Number(photo?.slot),
    label: String(photo?.label || `Photo ${photo?.slot}`).slice(0, 80),
    width: Number(photo?.width) || null,
    height: Number(photo?.height) || null,
    captured_at: photo?.captured_at || new Date().toISOString(),
  }
  const objectKey = String(photo?.object_key || '')
  if (objectKey) return { ...payload, object_key: objectKey }
  const dataUrl = String(photo?.data_url || photo?.preview_url || '')
  if (/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(dataUrl) && dataUrl.length <= 600_000) {
    return { ...payload, data_url: dataUrl }
  }
  return payload
}

export function photoPayloads(photos) {
  return Array.isArray(photos) ? photos.map(photoPayload) : []
}
