import axios from "axios"
import { useLocation, useNavigate } from "react-router-dom"

export const useVideoActions = (
  id,
  token,
  API_BASE,
  liked,
  setLiked,
  disliked,
  setDisliked,
  subscribed,
  setSubscribed,
  subscriberCount,
  setSubscriberCount,
  channelId,
  video,
  setVideo
) => {
  const navigate = useNavigate()
  const location = useLocation()
  const signIn = () => navigate("/signin", { state: { from: location.pathname + location.search } })

  const refreshVideoLikes = async () => {
    try {
      const res = await axios.get(`${API_BASE}/videos/${id}/likes`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      })

      const isLiked = Boolean(res.data.likedByUser);
      setLiked(isLiked);
      if (isLiked) {
        setDisliked(false);
      }
      setVideo(prev => ({
        ...prev,
        likes: res.data.totalLikes,
      }))
    } catch (err) {
      console.error("Failed to refresh likes:", err)
    }
  }

  const handleLike = async () => {
    if (!token) {
      signIn()
      return
    }

    try {
      if (liked) {
        await axios.delete(`${API_BASE}/videos/like/${id}`, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        })

        setLiked(false)
        setVideo(prev => ({
          ...prev,
          likes: Math.max((prev.likes || 1) - 1, 0),
        }))
      } else {
        await axios.post(
          `${API_BASE}/videos/like/${id}`,
          {},
          {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }
        )

        setLiked(true)
        setDisliked(false)
        setVideo(prev => ({
          ...prev,
          likes: (prev.likes || 0) + 1,
        }))
      }
      await refreshVideoLikes()
    } catch (err) {
      if (err.response?.status === 401) signIn()
      else console.error("Like action failed:", err)
    }
  }

  const handleDislike = async () => {
    if (!token) {
      signIn()
      return
    }

    if (disliked) {
      setDisliked(false)
    } else {
      setDisliked(true)
      if (liked) {
        try {
          await axios.delete(`${API_BASE}/videos/like/${id}`, {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          })
          setLiked(false)
          setVideo(prev => ({
            ...prev,
            likes: Math.max((prev.likes || 1) - 1, 0),
          }))
          await refreshVideoLikes()
        } catch (err) {
          console.error("Unlike on dislike failed:", err)
        }
      }
    }
  }

  const handleShare = () => {
    navigator.clipboard.writeText(window.location.href)
    alert("Link copied to clipboard!")
  }

  const handleSubscribe = async () => {
    if (!token) { signIn(); return }
    if (!channelId) return

    try {
      if (subscribed) {
        await axios.delete(`${API_BASE}/subscribe/${channelId}`, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        })

        setSubscribed(false)
        setSubscriberCount(prev => Math.max(prev - 1, 0))
      } else {
        await axios.post(
          `${API_BASE}/subscribe/${channelId}`,
          {
            videoId: id,
          },
          {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }
        )

        setSubscribed(true)
        setSubscriberCount(prev => prev + 1)
      }
    } catch (err) {
      if (err.response?.status === 401) signIn()
      else console.error("Subscription action failed:", err)
    }
  }

  return {
    handleLike,
    handleDislike,
    handleShare,
    handleSubscribe,
  }
}
