import { Link, useParams } from "react-router-dom"
import {  useState } from "react"
import HlsPlayer from "./HlsPlayer"
import VideoMeta from "./VideoMeta"
import { formatDate, formatNumber } from "../yourchannel/formatters"
import RelatedVideos from "./RelatedVideos"
import CommentSection from "./CommentSection"
import { useVideoData } from "./data/userVideoData"
import { useViewTracking } from "./data/useViewTracker"
import { useVideoActions } from "./data/uservideeoAction"
import { getSessionToken, getSessionUser } from "../../lib/session"
import { API_BASE_URL } from "../../../config/config"

const Watch = () => {
  const { id } = useParams()
  return <WatchPage key={id} id={id} />
}

const WatchPage = ({ id }) => {
  const token = getSessionToken()
  const [showFullDescription, setShowFullDescription] = useState(false)
  const [shareStatus, setShareStatus] = useState("")
  const currentUser = getSessionUser()

  const handleShare = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href)
      setShareStatus("Link copied.")
    } catch {
      setShareStatus("Couldn’t copy the link. You can copy it from the address bar.")
    }
  }

  const {
    video, setVideo, streamUrl, related, loading,
    liked, setLiked, disliked, setDisliked,
    subscribed, setSubscribed, subscriberCount, setSubscriberCount, channelId,
  } = useVideoData(id, token, API_BASE_URL)

const {
  viewIntervalRef,
  onVideoPlay, onVideoPause,        // ← use these now
  sendView, sendWatchTimeUpdate, getWatchDuration
} = useViewTracking(id, token, API_BASE_URL)

  const { handleLike, handleDislike, handleSubscribe } = useVideoActions(
    id, token, API_BASE_URL,
    liked, setLiked, disliked, setDisliked,
    subscribed, setSubscribed, subscriberCount, setSubscriberCount,
    channelId, video, setVideo
  )

  if (loading) {
    return (
      <div role="status" aria-label="Loading video">
        <div className="mf-workspace">
          <div className="mf-watch-grid">
            <div className="space-y-4">
              <div className="aspect-video bg-zinc-200 dark:bg-zinc-800 rounded-2xl animate-pulse" />
              <div className="h-7 bg-zinc-200 dark:bg-zinc-800 rounded-xl w-3/4 animate-pulse" />
              <div className="flex gap-3">
                <div className="w-10 h-10 rounded-full bg-zinc-200 dark:bg-zinc-800 animate-pulse" />
                <div className="flex-1 space-y-2">
                  <div className="h-4 bg-zinc-200 dark:bg-zinc-800 rounded w-1/3 animate-pulse" />
                  <div className="h-3 bg-zinc-200 dark:bg-zinc-800 rounded w-1/4 animate-pulse" />
                </div>
              </div>
            </div>
            <div className="hidden xl:flex flex-col gap-3">
              {[...Array(6)].map((_, i) => (
                <div key={i} className="flex gap-2">
                  <div className="w-40 h-24 bg-zinc-200 dark:bg-zinc-800 rounded-xl animate-pulse flex-shrink-0" />
                  <div className="flex-1 space-y-2 py-1">
                    <div className="h-3 bg-zinc-200 dark:bg-zinc-800 rounded animate-pulse" />
                    <div className="h-3 bg-zinc-200 dark:bg-zinc-800 rounded w-2/3 animate-pulse" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (!video) {
    return (
      <div className="mf-empty">
        <div className="text-center py-20">
          <h1 className="mf-workspace-title">Video unavailable</h1>
          <p className="mt-3 text-muted-foreground">This video may be private or removed.</p>
          <Link className="mf-button mt-5" to="/">Discover videos</Link>
        </div>
      </div>
    )
  }

  return (
    <div className="mf-workspace">
      <div className="mf-watch">
        <div className="mf-watch-grid">

          {/* LEFT — Player + Meta + Comments */}
          <div className="space-y-4 min-w-0">

            {/* Player */}
            <div className="w-full bg-black rounded-md overflow-hidden border border-border aspect-video">
              {streamUrl ? (
               <HlsPlayer
  src={streamUrl}
  token={token}
  videoId={id}
  onPlay={() => {
    onVideoPlay()                   // ← start timer
    if (viewIntervalRef.current) clearTimeout(viewIntervalRef.current)
    viewIntervalRef.current = setTimeout(() => {
      sendView(getWatchDuration())  // ← send view once after 20s
    }, 20000)
  }}
  onPause={() => {
    onVideoPause()                  // ← pause timer
    if (viewIntervalRef.current) clearTimeout(viewIntervalRef.current)
    const duration = getWatchDuration()
    if (duration >= 20) sendWatchTimeUpdate(duration, true)
  }}
  onEnded={() => {
    onVideoPause()                  // ← stop timer
    if (viewIntervalRef.current) clearTimeout(viewIntervalRef.current)
    sendWatchTimeUpdate(getWatchDuration(), true)
  }}
/>

              ) : (
                <div className="w-full h-full flex items-center justify-center text-zinc-300 text-sm">
                  Stream unavailable
                </div>
              )}
            </div>

            {/* Meta */}
            <VideoMeta
              video={video}
              channelId={channelId}
              subscriberCount={subscriberCount}
              subscribed={subscribed}
              liked={liked}
              disliked={disliked}
              showFullDescription={showFullDescription}
              setShowFullDescription={setShowFullDescription}
              handleLike={handleLike}
              handleDislike={handleDislike}
              handleShare={handleShare}
              shareStatus={shareStatus}
              handleSubscribe={handleSubscribe}
              formatViews={formatNumber}
              formatDate={formatDate}
            />

            {/* Comments */}
            <div className="border-t border-zinc-200 dark:border-zinc-800 pt-6">
              <CommentSection
                key={id}
                videoId={id}
                currentUser={currentUser}
                token={token}
                initialCount={video.comments || 0}
              />
            </div>
          </div>

          {/* RIGHT — Related */}
          <aside className="mf-watch-related" aria-label="Related videos">
            <div className="mf-section-heading"><h2>Up next</h2></div>
            <RelatedVideos videos={related} />
          </aside>

        </div>
      </div>
    </div>
  )
}

export default Watch
