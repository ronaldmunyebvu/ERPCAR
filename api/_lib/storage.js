import { randomUUID } from 'node:crypto'
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { rowBelongsTo } from './db.js'

const UPLOAD_EXPIRY = 300
const DOWNLOAD_EXPIRY = 900
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CONTENT_TYPES = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/avif': 'avif',
  'application/pdf': 'pdf',
}

let client = null

function storageClient() {
  if (client) return client
  const endpoint = process.env.AWS_ENDPOINT_URL_S3?.trim()
  const region = process.env.AWS_REGION?.trim()
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID?.trim()
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY?.trim()
  const bucket = process.env.NEON_STORAGE_BUCKET?.trim() || process.env.S3_BUCKET?.trim()
  if (!endpoint || !region || !accessKeyId || !secretAccessKey || !bucket) {
    throw new Error('Object storage is not configured on the server.')
  }
  client = new S3Client({
    endpoint,
    region,
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    credentials: {
      accessKeyId,
      secretAccessKey,
      ...(process.env.AWS_SESSION_TOKEN?.trim()
        ? { sessionToken: process.env.AWS_SESSION_TOKEN.trim() }
        : {}),
    },
  })
  return client
}

export function storageConfigured() {
  return Boolean(
    process.env.AWS_ENDPOINT_URL_S3?.trim() &&
      process.env.AWS_REGION?.trim() &&
      process.env.AWS_ACCESS_KEY_ID?.trim() &&
      process.env.AWS_SECRET_ACCESS_KEY?.trim() &&
      (process.env.NEON_STORAGE_BUCKET?.trim() || process.env.S3_BUCKET?.trim()),
  )
}

function bucketName() {
  return process.env.NEON_STORAGE_BUCKET?.trim() || process.env.S3_BUCKET?.trim()
}

function extensionFor(contentType) {
  const extension = CONTENT_TYPES[String(contentType || '').toLowerCase()]
  if (!extension) throw new Error('This file type cannot be uploaded. Use an image or PDF.')
  return extension
}

const TARGETS = ['rentals', 'cars', 'companies', 'customers']

function validateTarget(kind, id) {
  if (!TARGETS.includes(kind)) throw new Error('Invalid upload target.')
  if (id !== 'new' && !UUID.test(id)) throw new Error('Invalid upload target.')
}

export async function presignUpload({ companyId, kind, id, slot, contentType }) {
  const tenant = companyId === 'setup' ? 'setup' : UUID.test(companyId) ? companyId : ''
  if (!tenant) throw new Error('Session is missing tenant context.')
  validateTarget(kind, id)
  if (tenant === 'setup' && !(kind === 'companies' && id === 'new')) {
    throw new Error('Invalid upload target.')
  }
  if (kind === 'companies' && tenant !== 'setup' && id !== tenant) {
    throw new Error('Company logo not found.')
  }
  if (kind === 'rentals' && id !== 'new') {
    if (!(await rowBelongsTo('rentals', id, tenant))) throw new Error('Rental not found.')
  }
  if (kind === 'cars' && id !== 'new') {
    if (!(await rowBelongsTo('cars', id, tenant))) throw new Error('Vehicle not found.')
  }
  if (kind === 'customers' && id !== 'new') {
    if (!(await rowBelongsTo('customers', id, tenant))) throw new Error('Customer not found.')
  }
  const extension = extensionFor(contentType)
  const prefix = slot ? `${Number(slot)}-` : ''
  const key = `${tenant}/${kind}/${id}/${prefix}${randomUUID()}.${extension}`
  const url = await getSignedUrl(
    storageClient(),
    new PutObjectCommand({
      Bucket: bucketName(),
      Key: key,
      ContentType: contentType,
      CacheControl: 'private, max-age=0',
    }),
    { expiresIn: UPLOAD_EXPIRY },
  )
  return { key, uploadUrl: url, method: 'PUT', headers: { 'Content-Type': contentType }, expiresIn: UPLOAD_EXPIRY }
}

export async function assertObjectKey(key, companyId, options = {}) {
  if (typeof key !== 'string') throw new Error('Invalid image key.')
  const parts = key.split('/')
  if (parts.length !== 4) throw new Error('Invalid image key.')
  const [ownerCompany, kind, id, file] = parts
  const setupLogo = ownerCompany === 'setup' && kind === 'companies' && id === 'new'
  const ownedBySession = ownerCompany === companyId && UUID.test(ownerCompany)
  if (!setupLogo && !ownedBySession) throw new Error('Invalid image key.')
  validateTarget(kind, id)
  if (!/^[a-z0-9-]+\.(jpg|jpeg|png|webp|gif|bmp|tiff|heic|heif|avif|pdf)$/i.test(file)) {
    throw new Error('Invalid image key.')
  }
  if (options.kind && options.kind !== kind) throw new Error('Invalid image key.')
  if (options.id && id !== options.id) throw new Error('Invalid image key.')
  if (!setupLogo && kind !== 'companies' && id !== 'new') {
    if (!(await rowBelongsTo(kind, id, companyId))) throw new Error('Image not found.')
  }
  return { companyId: ownerCompany, kind, id, file }
}

export async function presignDownload(key) {
  const url = await getSignedUrl(
    storageClient(),
    new GetObjectCommand({ Bucket: bucketName(), Key: key }),
    { expiresIn: DOWNLOAD_EXPIRY },
  )
  return { url, expiresIn: DOWNLOAD_EXPIRY }
}
