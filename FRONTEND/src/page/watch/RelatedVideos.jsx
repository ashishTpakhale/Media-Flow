import VideoCard from "../home/VideoCard"

export default function RelatedVideos({ videos }) {
  if (!videos.length) return <p className="text-sm text-muted-foreground">No related videos yet.</p>
  return (
    <div className="mf-related">
      {videos.map(video => <VideoCard key={video.id} video={video} />)}
    </div>
  )
}
