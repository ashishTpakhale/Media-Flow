import { ArrowUpRight, Film, Play } from "lucide-react"
import { Link } from "react-router-dom"
import VideoThumbnail from "@/components/VideoThumbnail"
import { formatDate, formatDuration, formatNumber } from "../yourchannel/formatters"

export default function VideoCard({ video, featured = false }) {
  const watchPath = `/videos/${video.id || video._id}`
  const creator = video.user || video.channel
  const creatorName = creator?.displayName || creator?.username || creator?.name
  const views = video.views ?? 0

  return (
    <article className={featured ? "mf-feature" : "mf-video"}>
      <Link className="mf-video-image" to={watchPath} aria-label={`Watch ${video.title}`}>
        <Film className="mf-video-placeholder" size={40} aria-hidden="true" />
        {video.thumbnailUrl && <VideoThumbnail src={video.thumbnailUrl} fallback={null} alt=""
          loading={featured ? "eager" : "lazy"} decoding="async" />}
        {video.duration > 0 && <span className="mf-duration">{formatDuration(video.duration)}</span>}
        <span className="mf-video-play" aria-hidden="true"><Play size={19} fill="currentColor" /></span>
      </Link>
      <div className="mf-video-info">
        {featured && <p className="mf-overline mf-lead-label">Latest upload</p>}
        {featured ? (
          <h2><Link to={watchPath}>{video.title}</Link></h2>
        ) : (
          <h3><Link to={watchPath}>{video.title}</Link></h3>
        )}
        <div className="mf-video-details">
          {creatorName && (creator?.id ? <Link to={`/channel/${creator.id}`}>{creatorName}</Link> : <span>{creatorName}</span>)}
          <span>{formatNumber(views)} {views === 1 ? "view" : "views"}</span>
          {video.createdAt && <span>{formatDate(video.createdAt)}</span>}
        </div>
        {featured && video.description && <p className="mf-feature-description line-clamp-2">{video.description}</p>}
        {featured && (
          <Link className="mf-button mf-button-primary" to={watchPath}>
            <Play size={15} fill="currentColor" aria-hidden="true" /> Watch video <ArrowUpRight size={16} aria-hidden="true" />
          </Link>
        )}
      </div>
    </article>
  )
}
