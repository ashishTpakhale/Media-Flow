import VideoCard from "../home/VideoCard"
import { useEffect, useState } from "react"
import axios from "axios"
import { Link } from "react-router-dom"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { API_BASE_URL } from "../../../config/config"

const Subscriptions = () => {
  const token = localStorage.getItem("token")

  const [channels, setChannels] = useState([])
  const [videos, setVideos] = useState([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const load = async () => {
      try {
        const [channelRes, videoRes] = await Promise.all([
          axios.get(`${API_BASE_URL}/subscriptions`, {
            headers: { Authorization: `Bearer ${token}` },
          }),
          axios.get(`${API_BASE_URL}/subscriptions/videos`, {
            headers: { Authorization: `Bearer ${token}` },
          }),
        ])

        // Extract channel from each subscription item
        const subs = channelRes.data.data || []
        setChannels(subs.map(sub => sub.channel))

        setVideos(videoRes.data.videos || [])
      } catch {
        console.error("Subscriptions load failed:")
      } finally {
        setLoading(false)
      }
    }
    load()
  }, [token])

  const handleUnsubscribe = async (channelId) => {
    try {
      await axios.delete(`${API_BASE_URL}/subscribe/${channelId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      setChannels(prev => prev.filter(c => c.id !== channelId))
      setVideos(prev => prev.filter(v => v.user?.id !== channelId))
    } catch {
      console.error("Unsubscribe failed:")
    }
  }

  return (
    <div className="mf-workspace">
      <header className="mf-page-heading"><h1>Subscriptions</h1><p>Videos from channels you follow.</p></header>
      {loading ? <p className="mf-empty" role="status">Loading subscriptions…</p> : channels.length === 0 ? (
        <div className="mf-empty">
          <h2>No subscriptions yet</h2>
          <p>Follow a channel to see its uploads here.</p>
          <Link className="mf-button mt-4" to="/">Discover videos</Link>
        </div>
      ) : <>
      <section className="mb-8" aria-label="Subscribed channels">
        <div
          className="flex items-center gap-4 overflow-x-auto pb-2"
          style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
        >
          {channels.slice(0, 8).map(channel => (
            <Link
              key={channel.id}
              to={`/channel/${channel.id}`}
              className="flex flex-col items-center flex-shrink-0 hover:opacity-80 transition-opacity"
            >
              {channel.avatarUrl ? (
                <img
                  src={channel.avatarUrl}
                  alt={channel.username}
                  className="w-14 h-14 rounded-full object-cover"
                />
              ) : (
                <div className="w-14 h-14 rounded-full bg-zinc-300 dark:bg-zinc-700 flex items-center justify-center text-lg font-bold">
                  {channel.displayName?.[0]?.toUpperCase() || channel.username?.[0]?.toUpperCase() || "U"}
                </div>
              )}
              <span className="text-xs mt-1 w-14 text-center truncate">
                {channel.displayName || channel.username}
              </span>
            </Link>
          ))}

          {channels.length > 8 && (
            <Dialog>
              <DialogTrigger asChild>
                <Button variant="outline" className="flex-shrink-0">See All</Button>
              </DialogTrigger>
              <DialogContent className="max-h-[500px] overflow-y-auto">
                <DialogHeader>
                  <DialogTitle>All Subscriptions</DialogTitle>
                </DialogHeader>
                {channels.map(channel => (
                  <div key={channel.id} className="flex items-center justify-between py-2">
                    <div className="flex items-center gap-3">
                      {channel.avatarUrl ? (
                        <img
                          src={channel.avatarUrl}
                          alt={channel.username}
                          className="w-10 h-10 rounded-full object-cover"
                        />
                      ) : (
                        <div className="w-10 h-10 rounded-full bg-zinc-300 dark:bg-zinc-700 flex items-center justify-center font-bold">
                          {channel.displayName?.[0]?.toUpperCase() || "U"}
                        </div>
                      )}
                      <span>{channel.displayName || channel.username}</span>
                    </div>
                    <Button
                      variant="destructive"
                      size="sm"
                      onClick={() => handleUnsubscribe(channel.id)}
                    >
                      Unsubscribe
                    </Button>
                  </div>
                ))}
              </DialogContent>
            </Dialog>
          )}
        </div>
      </section>

      <div className="mf-section-heading"><h2>Latest videos</h2></div>
      {videos.length === 0 ? (
        <p className="text-gray-500 text-sm">No videos from subscribed channels yet.</p>
      ) : (
        <div className="mf-grid">
          {videos.map(video => <VideoCard key={video.id} video={video} />)}
        </div>
      )}
      </>}

    </div>
  )
}

export default Subscriptions