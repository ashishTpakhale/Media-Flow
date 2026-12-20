import { ArrowDown, ArrowUpRight, Film, RotateCw } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { Skeleton } from "@/components/ui/skeleton"
import VideoCard from "./VideoCard"
import { getSessionToken } from "@/lib/session"
import { API_BASE_URL } from "../../../config/config"

function FeedState({ error, retry }) {
  return (
    <section className="mf-feed-state" aria-labelledby="feed-state-title">
      <div className="mf-signal-art" aria-hidden="true">
        <div className="mf-signal-frame"><i /><i /><i /><i /><i /><i /><i /></div>
        <span className="mf-signal-cross">+</span>
      </div>
      <div className="mf-feed-message">
        <span className="mf-feed-icon"><Film size={21} aria-hidden="true" /></span>
        <h2 id="feed-state-title">{error ? "The feed is unavailable." : "No videos yet."}</h2>
        <p>{error ? "Try again to reconnect to the video catalog." : "Public uploads will appear here. Share the first video."}</p>
        {error ? (
          <button className="mf-button mf-button-primary" type="button" onClick={retry}><RotateCw size={16} /> Try again</button>
        ) : (
          <Link className="mf-button mf-button-primary" to="/upload">Upload a video <ArrowUpRight size={16} aria-hidden="true" /></Link>
        )}
      </div>
    </section>
  )
}

export default function Home() {
  const [videos, setVideos] = useState([])
  const [loading, setLoading] = useState(true)
  const [nextCursor, setNextCursor] = useState(null)
  const [error, setError] = useState(false)
  const pending = useRef(null)

  const fetchPage = useCallback(async (cursor = null) => {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setLoading(true)
    setError(false)
    try {
      const token = getSessionToken()
      const url = API_BASE_URL + "/feed/home" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "")
      const response = await fetch(url, {
        signal: controller.signal,
        headers: token ? { Authorization: "Bearer " + token } : {},
      })
      if (!response.ok) throw new Error("Feed unavailable")
      const data = await response.json()
      if (controller.signal.aborted) return
      if (!Array.isArray(data?.videos)) throw new Error("Invalid feed response")
      const page = data.videos.filter(video => typeof video?.id === "string" && typeof video.title === "string")
      setVideos(previous => {
        const items = new Map((cursor ? previous : []).map(video => [video.id, video]))
        for (const video of page) {
          if (!items.has(video.id)) items.set(video.id, video)
        }
        return Array.from(items.values())
      })
      setNextCursor(typeof data.nextCursor === "string" && data.nextCursor !== cursor ? data.nextCursor : null)
    } catch {
      if (!controller.signal.aborted) setError(true)
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    void fetchPage()
    return () => {
      pending.current?.abort()
      pending.current = null
    }
  }, [fetchPage])

  const [featured, ...rest] = videos

  return (
    <div className="mf-discover">
      <header className="mf-page-heading">
        <h1>Discover</h1>
        <p>Find your next watch.</p>
      </header>
      {featured ? <VideoCard video={featured} featured /> : loading ? (
        <div className="mf-feed-loading" role="status">
          <span className="sr-only">Loading videos</span>
          <Skeleton className="mf-lead-skeleton" />
          <div className="mf-grid" aria-hidden="true">
            {[0, 1, 2].map(index => <Skeleton className="aspect-video" key={index} />)}
          </div>
        </div>
      ) : <FeedState error={error} retry={() => fetchPage(nextCursor)} />}
      {rest.length > 0 && (
        <section className="mf-recent" aria-labelledby="recent-uploads">
          <div className="mf-section-heading"><h2 id="recent-uploads">Recent uploads</h2></div>
          <div className="mf-grid">
            {rest.map(video => <VideoCard key={video.id} video={video} />)}
          </div>
        </section>
      )}
      {featured && error && <p className="mf-feed-feedback" role="alert">Couldn’t load more videos.</p>}
      {nextCursor && (featured || !error) && (
        <button type="button" className="mf-button mf-more" disabled={loading} onClick={() => fetchPage(nextCursor)}>
          {loading ? "Loading…" : error ? "Try again" : "Load more"} <ArrowDown size={15} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
