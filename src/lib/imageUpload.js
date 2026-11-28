const MAX_DIMENSION = 1600
const JPEG_QUALITY = 0.82
const MAX_BYTES = 2_000_000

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

export async function prepareImageUpload(file) {
  if (!file) throw new Error('Choose an image first.')
  if (!String(file.type || '').startsWith('image/')) {
    throw new Error('Only image files can be uploaded.')
  }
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
  return { blob, dataUrl, contentType: 'image/jpeg' }
}
