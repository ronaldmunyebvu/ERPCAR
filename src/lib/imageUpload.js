const MAX_DIMENSION = 1600
const JPEG_QUALITY = 0.82
const MAX_BYTES = 2_000_000
const MAX_DOCUMENT_BYTES = 10_000_000
const MAX_DOCUMENT_LABEL = '10 MB'

const IMAGE_EXTENSIONS = /\.(jpe?g|png|gif|webp|bmp|tiff?|heic|heif|avif)$/i

const EXTENSION_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
}

function extensionOf(name) {
  const match = /\.([a-z0-9]+)$/i.exec(String(name || ''))
  return match ? match[1].toLowerCase() : ''
}

export function isPdfFile(file) {
  return (
    String(file?.type || '').toLowerCase() === 'application/pdf' || extensionOf(file?.name) === 'pdf'
  )
}

export function isImageFile(file) {
  return (
    String(file?.type || '').toLowerCase().startsWith('image/') ||
    IMAGE_EXTENSIONS.test(String(file?.name || ''))
  )
}

function imageContentType(file) {
  const type = String(file?.type || '').toLowerCase()
  if (type.startsWith('image/')) return type
  return EXTENSION_TYPES[extensionOf(file?.name)] || ''
}

function loadFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('This image could not be read. Try another photo.'))
    }
    image.src = url
  })
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('This file could not be read. Try another document.'))
    reader.readAsDataURL(file)
  })
}

async function prepareImage(file) {
  const image = await loadFile(file)
  const width = image.naturalWidth || image.width
  const height = image.naturalHeight || image.height
  if (!width || !height) throw new Error('This image could not be read. Try another photo.')
  const scale = Math.min(1, MAX_DIMENSION / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext('2d')
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY)
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error('This image could not be prepared.'))),
      'image/jpeg',
      JPEG_QUALITY,
    )
  })
  if (blob.size > MAX_BYTES) {
    throw new Error('This image is too large. Retake it at a lower resolution and try again.')
  }
  return { blob, dataUrl, contentType: 'image/jpeg', document: false }
}

/**
 * Prepares a file for upload. Images are normalised to JPEG, while PDFs and
 * scanned documents are uploaded as-is. When `allowDocuments` is false only
 * images are accepted.
 */
export async function prepareImageUpload(file, { allowDocuments = false } = {}) {
  if (!file) throw new Error('Choose a file first.')

  if (isPdfFile(file)) {
    if (!allowDocuments) throw new Error('Only image files can be uploaded.')
    if (file.size > MAX_DOCUMENT_BYTES) {
      throw new Error(`This PDF is too large. The maximum size is ${MAX_DOCUMENT_LABEL}.`)
    }
    const dataUrl = await readAsDataUrl(file)
    return { blob: file, dataUrl, contentType: 'application/pdf', document: true }
  }

  if (!isImageFile(file)) {
    throw new Error(
      allowDocuments ? 'Upload a photo or a PDF document.' : 'Only image files can be uploaded.',
    )
  }

  try {
    return await prepareImage(file)
  } catch (error) {
    // Some browsers cannot decode every image format (e.g. HEIC, TIFF). Upload
    // the original file unchanged so those formats still work.
    const contentType = imageContentType(file)
    if (!contentType) throw error
    if (file.size > MAX_DOCUMENT_BYTES) {
      throw new Error(`This image is too large. The maximum size is ${MAX_DOCUMENT_LABEL}.`)
    }
    const dataUrl = await readAsDataUrl(file)
    return { blob: file, dataUrl, contentType, document: false }
  }
}
