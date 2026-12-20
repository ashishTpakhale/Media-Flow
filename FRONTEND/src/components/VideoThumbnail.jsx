import { useEffect, useState } from "react"
import { API_BASE_URL } from "../../config/config"

function resolveThumbnail(src, base) {
  if (typeof src !== "string" || !src.trim()) return null
  try {
    return new URL(src, base)
  } catch {
    return null
  }
}

export default function VideoThumbnail({ src, fallback = "/video-placeholder.svg", ...imageProps }) {
  const token = localStorage.getItem("token")
  const [protectedImage, setProtectedImage] = useState(null)
  const api = new URL(API_BASE_URL, window.location.origin)
  const url = resolveThumbnail(src, api)
  const protectedUrl = token && url?.origin === api.origin && url.pathname.startsWith("/api/videos/media/")
    ? url.href
    : null

  useEffect(() => {
    if (!protectedUrl) return
    const controller = new AbortController()
    let objectUrl
    fetch(protectedUrl, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    }).then((response) => {
      if (!response.ok) throw new Error("Thumbnail unavailable")
      return response.blob()
    }).then((blob) => {
      if (controller.signal.aborted) return
      objectUrl = URL.createObjectURL(blob)
      setProtectedImage({ url: protectedUrl, token, objectUrl })
    }).catch(() => {})
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [protectedUrl, token])

  const matches = protectedImage?.url === protectedUrl && protectedImage?.token === token
  const resolved = protectedUrl ? (matches ? protectedImage.objectUrl : fallback) : (url?.href || fallback)
  const [failed, setFailed] = useState(null)
  const effectiveSrc = failed === resolved ? fallback : resolved
  if (!effectiveSrc) return null
  return <img {...imageProps} src={effectiveSrc} onError={event => {
    setFailed(resolved)
    imageProps.onError?.(event)
  }} />
}
