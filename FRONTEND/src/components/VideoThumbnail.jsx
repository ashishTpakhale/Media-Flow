import { useEffect, useState } from "react"
import { API_BASE_URL } from "../../config/config"

export default function VideoThumbnail({ src, fallback = "/placeholder.jpg", ...imageProps }) {
  const token = localStorage.getItem("token")
  const [protectedImage, setProtectedImage] = useState(null)
  const api = new URL(API_BASE_URL, window.location.origin)
  const url = src ? new URL(src, api) : null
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
  return <img {...imageProps} src={protectedUrl ? (matches ? protectedImage.objectUrl : fallback) : (url?.href || fallback)} />
}
