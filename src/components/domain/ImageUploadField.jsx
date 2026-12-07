import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { Button, Field, Spinner } from '@/components/ui'
import { PhotoImage } from '@/components/domain/PhotoImage'
import { isLiveMode } from '@/db'
import { prepareImageUpload } from '@/lib/imageUpload'
import { uploadPhotoBlob } from '@/lib/storage'

const DOCUMENT_ACCEPT =
  'image/*,application/pdf,.pdf,.jpg,.jpeg,.png,.webp,.gif,.bmp,.tif,.tiff,.heic,.heif,.avif'

export function ImageUploadField({
  label,
  hint,
  required,
  photo = {},
  src = '',
  onPhotoChange,
  kind,
  id = 'new',
  className,
  allowDocuments = false,
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const upload = async (event) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setBusy(true)
    setError(null)
    try {
      const prepared = await prepareImageUpload(file, { allowDocuments })
      if (!isLiveMode()) {
        onPhotoChange?.({ object_key: '', preview_url: prepared.dataUrl })
        return
      }
      const objectKey = await uploadPhotoBlob(prepared.blob, {
        kind,
        id,
        contentType: prepared.contentType,
      })
      onPhotoChange?.({ object_key: objectKey, preview_url: prepared.dataUrl })
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(false)
    }
  }

  const remove = () => {
    setError(null)
    onPhotoChange?.({ object_key: '', preview_url: '' })
  }

  const hasPhoto = Boolean(photo?.object_key || photo?.preview_url || src)

  return (
    <Field label={label} hint={hint} required={required} className={className}>
      <div className="flex flex-wrap items-center gap-3">
        <PhotoImage
          photo={{ object_key: photo?.object_key, preview_url: photo?.preview_url }}
          src={!photo?.object_key && !photo?.preview_url ? src : ''}
          alt={label || 'Image'}
          className="h-20 w-28 rounded-lg border border-ink-200 bg-ink-50 object-cover"
        />
        <input
          type="file"
          accept={allowDocuments ? DOCUMENT_ACCEPT : 'image/*'}
          {...(allowDocuments ? {} : { capture: 'environment' })}
          disabled={busy}
          onChange={upload}
          className="text-xs text-ink-600"
        />
        {busy && <Spinner className="h-4 w-4" />}
        {hasPhoto && (
          <Button variant="ghost" size="sm" onClick={remove} disabled={busy}>
            <Trash2 size={13} />
            Remove
          </Button>
        )}
      </div>
      {error && <p className="mt-1 text-xs font-medium text-red-600">{error}</p>}
    </Field>
  )
}
