import VideoThumbnail from "@/components/VideoThumbnail"
import { useCallback, useEffect, useState } from "react"
import { useNavigate, Link } from "react-router-dom"
import axios from "axios"
import { Trash2, Clock } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { API_BASE_URL } from "../../../config/config"

const HistoryPage = () => {
  const navigate = useNavigate()
  const token = localStorage.getItem("token")

  const [history, setHistory] = useState([])
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [anchors, setAnchors] = useState([null])
  const [nextCursor, setNextCursor] = useState(null)
  const cursor = anchors[page - 1]
  const limit = 10

  const fetchHistory = useCallback(async (signal) => {
    try {
      setLoading(true)
      const res = await axios.get(`${API_BASE_URL}/feed/history?page=${page}&limit=${limit}${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`, {
        signal,
        headers: { Authorization: `Bearer ${token}` },
      })
      const data = res.data.data || []
      if (signal.aborted) return
      setHistory(data)
      setNextCursor(res.data.nextCursor ?? null)
    } catch {
      if (!signal.aborted) console.error("Fetch history error:")
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [page, limit, token, cursor])

  useEffect(() => {
    const controller = new AbortController()
    void fetchHistory(controller.signal)
    return () => controller.abort()
  }, [fetchHistory])

  const deleteOne = async (videoId) => {
    try {
      await axios.delete(`${API_BASE_URL}/feed/history/${videoId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      setHistory(prev => prev.filter(item => item.videoId !== videoId))
    } catch {
      console.error("Delete error:")
    }
  }

  const clearAll = async () => {
    try {
      await axios.delete(`${API_BASE_URL}/feed/history`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      setHistory([])
      setAnchors([null])
      setNextCursor(null)
      setPage(1)
    } catch {
      console.error("Clear history error:")
    }
  }

  const formatDate = (dateString) => {
    const date = new Date(dateString)
    const now = new Date()
    const diffDays = Math.floor((now - date) / (1000 * 60 * 60 * 24))
    if (diffDays === 0) return "Today"
    if (diffDays === 1) return "Yesterday"
    if (diffDays < 7) return `${diffDays} days ago`
    return date.toLocaleDateString()
  }

  const formatDuration = (seconds) => {
    if (!seconds) return ""
    const m = Math.floor(seconds / 60)
    const s = seconds % 60
    return `${m}:${s.toString().padStart(2, "0")}`
  }

  return (
    <div className="mf-workspace">

      <header className="mf-page-heading flex flex-wrap items-end justify-between gap-4">
        <div><h1>Watch history</h1><p>Pick up with videos you’ve watched.</p></div>
        {history.length > 0 && (
          <Button
            variant="ghost"
            className="text-red-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950 text-sm"
            onClick={clearAll}
          >
            <Trash2 className="w-4 h-4 mr-2" />
            Clear all
          </Button>
        )}
      </header>

      {/* Loading */}
      {loading ? (
        <div className="space-y-4">
          {[...Array(6)].map((_, i) => (
            <div key={i} className="flex gap-3">
              <Skeleton className="w-40 h-24 rounded-xl flex-shrink-0 bg-zinc-200 dark:bg-zinc-800" />
              <div className="flex-1 space-y-2 py-1">
                <Skeleton className="h-4 w-3/4 bg-zinc-200 dark:bg-zinc-800" />
                <Skeleton className="h-3 w-1/3 bg-zinc-200 dark:bg-zinc-800" />
                <Skeleton className="h-3 w-1/4 bg-zinc-200 dark:bg-zinc-800" />
              </div>
            </div>
          ))}
        </div>
      ) : history.length === 0 ? (
        <div className="mf-empty">
          <Clock className="mx-auto mb-3 size-8" aria-hidden="true" />
          <h3 className="text-lg font-semibold text-zinc-600 dark:text-zinc-400 mb-1">No watch history</h3>
          <p className="text-sm text-zinc-400 dark:text-zinc-500">Videos you watch will appear here</p>
          <Button className="mt-6" onClick={() => navigate("/")}>Browse videos</Button>
        </div>
      ) : (
        <div className="space-y-2">
          {history.map((item) => {
            const video = item.video
            return (
              <div
                key={item.id}
                className="mf-library-row group"
              >
                {/* Thumbnail */}
                <Link className="mf-library-image" to={`/videos/${video.id}`} aria-label={`Watch ${video.title}`}>
                  <VideoThumbnail src={video.thumbnailUrl} alt="" loading="lazy" />
                  {video.duration && (
                    <span className="absolute bottom-1.5 right-1.5 bg-black/80 text-white text-[10px] px-1.5 py-0.5 rounded font-medium">
                      {formatDuration(video.duration)}
                    </span>
                  )}
                </Link>

                {/* Info */}
                <div className="flex-1 min-w-0 py-1">
                  <h3 className="font-semibold leading-snug line-clamp-2">
                    <Link to={`/videos/${video.id}`} className="hover:underline">{video.title}</Link>
                  </h3>
                  <Link
                    to={`/channel/${video.user?.id}`}
                    className="block text-xs text-zinc-500 dark:text-zinc-400 mt-1 hover:text-zinc-800 dark:hover:text-zinc-200 transition-colors"
                  >
                    {video.user?.displayName || video.user?.username || "Unknown Channel"}
                  </Link>
                  <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-1">
                    {formatDate(item.watchedAt)}
                  </p>
                  {video.views !== undefined && (
                    <p className="text-xs text-zinc-400 dark:text-zinc-500">
                      {video.views} views
                    </p>
                  )}
                </div>

                {/* Delete */}
                <button
                  onClick={() => deleteOne(item.videoId)}
                  aria-label={`Remove ${video.title} from history`}
                  className="mf-icon text-muted-foreground hover:text-destructive self-start shrink-0"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            )
          })}
        </div>
      )}

      {/* Pagination */}
      {!loading && (history.length > 0 || page > 1 || nextCursor) && (
        <div className="flex justify-center items-center gap-4 mt-8">
          <Button
            variant="outline"
            disabled={page === 1}
            onClick={() => { setLoading(true); setPage(p => p - 1) }}
            className="dark:border-zinc-700"
          >
            Previous
          </Button>
          <span className="text-sm text-zinc-500">Page {page}</span>
          <Button
            variant="outline"
            disabled={!nextCursor}
            onClick={() => { setLoading(true); setAnchors(prev => [...prev.slice(0, page), nextCursor]); setPage(p => p + 1) }}
            className="dark:border-zinc-700"
          >
            Next
          </Button>
        </div>
      )}

    </div>
  )
}

export default HistoryPage