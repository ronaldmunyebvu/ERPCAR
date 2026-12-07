import { useEffect, useState } from 'react'
import { FileText } from 'lucide-react'
import { signedPhotoUrl } from '@/lib/storage'
import { cn } from '@/lib/utils'

function looksLikePdf(value) {
  const text = String(value || '').toLowerCase()
  return text.startsWith('data:application/pdf') || /\.pdf($|[?#])/.test(text)
}

export function PhotoImage({ photo, src: directSrc, alt, className, ...props }) {
  const dataUrl = String(photo?.data_url || photo?.preview_url || '')
  const objectKey = String(photo?.object_key || '')
  const srcValue = String(directSrc || dataUrl)
  const [src, setSrc] = useState(srcValue)
  const [failed, setFailed] = useState(false)

  const isDocument = looksLikePdf(srcValue) || looksLikePdf(objectKey)

  useEffect(() => {
    let active = true
    setFailed(false)
    if (srcValue) {
      setSrc(srcValue)
      return () => {
        active = false
      }
    }
    if (!objectKey) {
      setSrc('')
      return () => {
        active = false
      }
    }
    signedPhotoUrl(objectKey)
      .then((url) => {
        if (active) setSrc(url)
      })
      .catch(() => {
        if (active) setSrc('')
      })
    return () => {
      active = false
    }
  }, [srcValue, objectKey])

  if (isDocument || (failed && src)) {
    return (
      <a
        href={src || undefined}
        target="_blank"
        rel="noreferrer"
        title={isDocument ? 'Open PDF document' : 'Open document'}
        className={cn(
          'flex flex-col items-center justify-center gap-1 bg-ink-50 text-center text-ink-500 transition hover:bg-ink-100 hover:text-brand-600',
          className,
        )}
      >
        <FileText size={22} />
        <span className="text-[10px] font-semibold uppercase tracking-wide">
          {isDocument ? 'PDF' : 'Open'}
        </span>
      </a>
    )
  }

  return (
    <img
      src={src}
      alt={alt}
      className={cn(className)}
      onError={() => setFailed(true)}
      {...props}
    />
  )
}
