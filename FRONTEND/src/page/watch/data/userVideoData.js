import { useEffect, useState } from "react"
import axios from "axios"

export const useVideoData = (id, token, API_BASE) => {
  const [video, setVideo] = useState(null)
  const [streamUrl, setStreamUrl] = useState(null)
  const [related, setRelated] = useState([])
  const [loading, setLoading] = useState(true)
  const [liked, setLiked] = useState(false)
  const [disliked, setDisliked] = useState(false)
  const [subscribed, setSubscribed] = useState(false)
  const [subscriberCount, setSubscriberCount] = useState(0)
  const [channelId, setChannelId] = useState(null)

  useEffect(() => {
    if (!id) return

    const controller = new AbortController()
    const options = {
      signal: controller.signal,
      timeout: 10000,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }
    setVideo(null)
    setStreamUrl(null)
    setRelated([])
    setLiked(false)
    setDisliked(false)
    setSubscribed(false)
    setSubscriberCount(0)
    setChannelId(null)
    const load = async () => {
      try {
        setLoading(true)

        const videoRes = await axios.get(`${API_BASE}/videos/${id}`, options)
        const videoData = videoRes.data.video ?? videoRes.data
        if (controller.signal.aborted) return
        setVideo(videoData)
        setStreamUrl(videoData.streamUrl || null)
        setLoading(false)
        const channelIdFromVideo = videoData.user?.id
        setChannelId(channelIdFromVideo)
        const [recRes, likeRes] = await Promise.allSettled([
          axios.get(`${API_BASE}/videos/${id}/recommend`, options),
          axios.get(`${API_BASE}/videos/${id}/likes`, options),
        ])
        if (controller.signal.aborted) return

        if (likeRes.status === "fulfilled") setVideo(prev => ({ ...prev, likes: likeRes.value?.data?.totalLikes ?? prev.likes }))

        setLiked(likeRes.value?.data?.likedByUser || false)
        setRelated(Array.isArray(recRes.value?.data?.videos) ? recRes.value.data.videos : [])

        if (channelIdFromVideo) {
          const [subCountRes, subCheckRes] = await Promise.allSettled([
            axios.get(`${API_BASE}/subscribers/${channelIdFromVideo}`, options),
            token
              ? axios.get(`${API_BASE}/subscribe/check/${channelIdFromVideo}`, options)
              : Promise.resolve(null),
          ])

          if (controller.signal.aborted) return
          setSubscriberCount(subCountRes.value?.data?.subscribers || 0)
          setSubscribed(subCheckRes.value?.data?.subscribed || false)
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          console.error("Watch load failed:", err)
          setVideo(null)
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }

    load()
    return () => controller.abort()
  }, [id, token, API_BASE])

  return {
    video,
    setVideo,
    streamUrl,
    related,
    loading,
    liked,
    setLiked,
    disliked,
    setDisliked,
    subscribed,
    setSubscribed,
    subscriberCount,
    setSubscriberCount,
    channelId,
  }
}
