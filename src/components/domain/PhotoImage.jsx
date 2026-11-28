import { useEffect, useState } from 'react'
import { signedPhotoUrl } from '@/lib/storage'
import { cn } from '@/lib/utils'

export function PhotoImage({ photo, src: directSrc, alt, className, ...props }) {
  const dataUrl = String(photo?.data_url || photo?.preview_url || '')
  const objectKey = String(photo?.object_key || '')
  const srcValue = String(directSrc || dataUrl)
  const [src, setSrc] = useState(srcValue)

  useEffect(() => {
    let active = true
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

  return <img src={src} alt={alt} className={cn(className)} {...props} />
}
