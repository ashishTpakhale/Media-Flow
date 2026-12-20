import { Share2, ThumbsUp, ThumbsDown, ChevronDown } from "lucide-react"
import { Link } from "react-router-dom"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"

export default function VideoMeta({
  video, channelId, subscriberCount, subscribed, liked, disliked,
  showFullDescription, setShowFullDescription, handleLike, handleDislike, handleShare,
  handleSubscribe, formatViews, formatDate, shareStatus,
}) {
  const name = video.user?.displayName || video.user?.username || "Unknown channel"
  return (
    <section className="mf-watch-meta" aria-labelledby="video-title">
      <h1 id="video-title">{video.title}</h1>
      <p className="mf-watch-stats">{formatViews(video.views)} views{video.createdAt && ` · ${formatDate(video.createdAt)}`}</p>
      <div className="mf-watch-actions">
        <div className="mf-watch-channel">
          <Link to={`/channel/${channelId}`}>
            <Avatar className="size-10">
              <AvatarImage src={video.user?.avatarUrl} />
              <AvatarFallback>{name[0].toUpperCase()}</AvatarFallback>
            </Avatar>
            <span><strong>{name}</strong><small>{formatViews(subscriberCount)} subscribers</small></span>
          </Link>
          <button type="button" className={`mf-button ${subscribed ? "" : "mf-button-primary"}`}
            aria-pressed={subscribed} onClick={handleSubscribe}>{subscribed ? "Subscribed" : "Subscribe"}</button>
        </div>
        <div className="mf-watch-tools">
          <button type="button" className="mf-button" onClick={handleLike} aria-label={`Like, ${formatViews(video.likes)} likes`} aria-pressed={liked}>
            <ThumbsUp size={17} /> {formatViews(video.likes)}
          </button>
          <button type="button" className="mf-icon" onClick={handleDislike} aria-label="Dislike" aria-pressed={disliked}>
            <ThumbsDown size={17} />
          </button>
          <button type="button" className="mf-button" onClick={handleShare}><Share2 size={17} /> Share</button>
        </div>
      </div>
      <div role="status" className={shareStatus ? "mf-watch-stats mt-3" : "sr-only"}>{shareStatus}</div>
      {video.description && (
        <div className="mf-watch-description">
          <p className={`whitespace-pre-wrap ${showFullDescription ? "" : "line-clamp-2"}`}>{video.description}</p>
          {video.description.length > 100 && (
            <button type="button" className="mf-button mt-3" aria-expanded={showFullDescription}
              onClick={() => setShowFullDescription(previous => !previous)}>
              {showFullDescription ? "Show less" : "Read more"} <ChevronDown size={16} />
            </button>
          )}
        </div>
      )}
    </section>
  )
}
