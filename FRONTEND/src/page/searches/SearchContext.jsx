
import { useCallback, useEffect, useRef, useState } from "react"
import { Link, useSearchParams, useNavigate } from "react-router-dom"
import axios from "axios"
import { Clock, Eye, User, CheckCircle2 } from "lucide-react"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import { Skeleton } from "@/components/ui/skeleton"
import { API_BASE_URL } from "../../../config/config"

const SearchResultsPage = () => {
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const query = searchParams.get("q")
  const requestController = useRef(null)

  const [results, setResults] = useState({ items: [], nextCursor: null })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [intent, setIntent] = useState(null)
  const [filterType, setFilterType] = useState("all") // all, videos, channels

  const fetchResults = useCallback(async (cursor = null, signal) => {
    try {
      setLoading(true)
      setError(null)

      const url = cursor
        ? `${API_BASE_URL}/search?q=${encodeURIComponent(query)}&cursor=${encodeURIComponent(cursor)}`
        : `${API_BASE_URL}/search?q=${encodeURIComponent(query)}`

      const res = await axios.get(url, {
        signal,
        headers: {
          ...(localStorage.getItem("token") && { Authorization: `Bearer ${localStorage.getItem("token")}` }),
        },
      })

      if (signal?.aborted) return
      setIntent(res.data.intent)

// Transform backend results → frontend format
const parsedItems = (res.data.results || []).map(entry => ({
  ...entry.data,
  type: entry.type
}))

if (cursor) {
  setResults((prev) => ({
    items: [...prev.items, ...parsedItems],
    nextCursor: res.data.nextCursor,
  }))
} else {
  setResults({
    items: parsedItems,
    nextCursor: res.data.nextCursor,
  })
}

    } catch {
      if (signal?.aborted) return
      console.error("Search error:")
      setError("Failed to load search results")
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [query])

  useEffect(() => {
    if (!query) { navigate("/", { replace: true }); return }
    const controller = new AbortController()
    requestController.current = controller
    setResults({ items: [], nextCursor: null })
    setIntent(null)
    void fetchResults(null, controller.signal)
    return () => controller.abort()
  }, [query, navigate, fetchResults])

  const loadMore = () => {
    if (results.nextCursor && !loading) {
      fetchResults(results.nextCursor, requestController.current?.signal)
    }
  }

  // Filter results
  const filteredResults = results.items.filter(item => {
    if (filterType === "all") return true
    if (filterType === "videos") return item.type === "video"
    if (filterType === "channels") return item.type === "channel"
    return true
  })

  const formatViews = (count) => {
    if (count >= 1000000) return `${(count / 1000000).toFixed(1)}M`
    if (count >= 1000) return `${(count / 1000).toFixed(1)}K`
    return count.toString()
  }

  const formatDate = (date) => {
    const now = new Date()
    const past = new Date(date)
    const diffTime = Math.abs(now - past)
    const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24))

    if (diffDays === 0) return "Today"
    if (diffDays === 1) return "Yesterday"
    if (diffDays < 7) return `${diffDays} days ago`
    if (diffDays < 30) return `${Math.floor(diffDays / 7)} weeks ago`
    if (diffDays < 365) return `${Math.floor(diffDays / 30)} months ago`
    return `${Math.floor(diffDays / 365)} years ago`
  }

  if (!query) return null

  return (
    <div className="mf-workspace">
      <div className="max-w-6xl">
        
        <header className="mf-page-heading">
          <h1>Search results</h1>
          <p>Results for “{query}”</p>
        </header>
        <div className="mf-tabs mb-5" role="group" aria-label="Result type">
          {["all", "videos", "channels"].map(type => (
            <button type="button" key={type} aria-pressed={filterType === type}
              onClick={() => setFilterType(type)}>{type}</button>
          ))}
        </div>
        {intent && typeof intent === "object" && (
          <p className="sr-only">{intent.video > intent.channel ? "Video-focused results" :
            intent.channel > intent.video ? "Channel-focused results" : "Mixed results"}</p>
        )}

        {/* Error State */}
        {error && (
          <div role="alert" className="bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-800 rounded-lg p-4 mb-6">
            <p className="text-red-600 dark:text-red-400">{error}</p>
            <button type="button" className="mf-button mt-3" onClick={() => fetchResults(null, requestController.current?.signal)}>Try again</button>
          </div>
        )}

        {/* Results */}
        <div className="space-y-3 sm:space-y-4">
          {filteredResults.map((item, index) => (
            <div key={`${item.type}-${item.id}-${index}`}>
              {item.type === "video" ? (
                <VideoResult
                  video={item}

                  formatViews={formatViews}
                  formatDate={formatDate}
                />
              ) : (
                <ChannelResult
                  channel={item}

                />
              )}
            </div>
          ))}

          {/* Loading Skeleton */}
          {loading && (
            <>
              <SearchResultSkeleton />
              <SearchResultSkeleton />
              <SearchResultSkeleton />
            </>
          )}

          {/* No Results */}
          {!loading && !error && filteredResults.length === 0 && (
            <div className="mf-empty">
              <div className="w-24 h-24 sm:w-32 sm:h-32 mx-auto mb-4 bg-gray-100 dark:bg-zinc-800 rounded-full flex items-center justify-center">
                <Eye className="w-10 h-10 sm:w-16 sm:h-16 text-gray-400 dark:text-gray-600" />
              </div>
              <p className="text-base sm:text-lg text-gray-600 dark:text-gray-400 mb-2">
                No results found for "{query}"
              </p>
              <p className="text-sm text-gray-500 dark:text-gray-500">
                Try different keywords or remove search filters
              </p>
            </div>
          )}

          {/* Load More */}
          {results.nextCursor && !loading && (
            <div className="flex justify-center py-8">
              <button
                onClick={loadMore}
                className="px-6 py-2.5 bg-gray-100 dark:bg-zinc-800 hover:bg-gray-200 dark:hover:bg-zinc-700 rounded-full font-medium transition-colors flex items-center gap-2"
              >
                Load more results
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/* ==================== VIDEO RESULT COMPONENT ==================== */
const VideoResult = ({ video, formatViews, formatDate }) => {
  return (
    <Link
      to={`/videos/${video.id}`}
      className="flex flex-col sm:flex-row gap-3 sm:gap-4 cursor-pointer group hover:bg-accent p-2 rounded-lg transition-colors"
    >
      {/* Thumbnail */}
      <div className="relative flex-shrink-0 w-full sm:w-80 h-48 sm:h-44 bg-gray-200 dark:bg-zinc-800 rounded-xl overflow-hidden">
        {video.thumbnailUrl ? (
          <img
            src={video.thumbnailUrl}
            alt={video.title}
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center">
            <Eye className="w-12 h-12 text-gray-400 dark:text-gray-600" />
          </div>
        )}
        {video.duration && (
          <div className="absolute bottom-2 right-2 bg-black/80 text-white text-xs px-1.5 py-0.5 rounded font-medium">
            {video.duration}
          </div>
        )}
      </div>

      {/* Info */}
      <div className="flex-1 py-0 sm:py-1">
        <h3 className="text-base sm:text-lg font-semibold line-clamp-2 mb-1.5 sm:mb-2 group-hover:underline transition-colors">
          {video.title}
        </h3>

        <div className="flex items-center gap-2 text-xs sm:text-sm text-gray-600 dark:text-gray-400 mb-2 sm:mb-3">
          <span className="flex items-center gap-1">
            <Eye className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
            {formatViews(video.views)} views
          </span>
          <span>•</span>
          <span className="flex items-center gap-1">
            <Clock className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
            {formatDate(video.createdAt)}
          </span>
        </div>

        {/* Channel Info */}
        <div className="flex items-center gap-2 mb-2 sm:mb-3">
          <Avatar className="w-5 h-5 sm:w-6 sm:h-6">
            <AvatarImage src={video.channel?.avatarUrl} />
            <AvatarFallback className="text-xs">
              {video.channel?.username?.[0]?.toUpperCase() || "U"}
            </AvatarFallback>
          </Avatar>
          <span className="text-xs sm:text-sm text-gray-700 dark:text-gray-300 hover:text-black dark:hover:text-white transition-colors">
            {video.channel?.username || "Unknown Channel"}
          </span>
          {video.channel?.verified && (
            <CheckCircle2 className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-gray-600 dark:text-gray-400" />
          )}
        </div>

        {/* Description — hidden on small mobile to save space */}
        {video.description && (
          <p className="hidden sm:block text-sm text-gray-600 dark:text-gray-400 line-clamp-2">
            {video.description}
          </p>
        )}
      </div>
    </Link>
  )
}

/* ==================== CHANNEL RESULT COMPONENT ==================== */
const ChannelResult = ({ channel }) => {
  const formatSubscribers = (count) => {
    if (count >= 1000000) return `${(count / 1000000).toFixed(1)}M`
    if (count >= 1000) return `${(count / 1000).toFixed(1)}K`
    return count.toString()
  }

  return (
    <Link
      to={`/channel/${channel.id}`}
      className="flex items-start gap-3 sm:gap-6 cursor-pointer group hover:bg-accent p-3 sm:p-4 rounded-lg transition-colors"
    >
      <Avatar className="w-16 h-16 sm:w-32 sm:h-32 flex-shrink-0 group-hover:ring-2 ring-ring transition-all">
        <AvatarImage src={channel.avatarUrl} />
        <AvatarFallback className="text-xl sm:text-3xl">
          {channel.username?.[0]?.toUpperCase() || "U"}
        </AvatarFallback>
      </Avatar>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5 sm:gap-2 mb-1 sm:mb-2">
          <h3 className="text-base sm:text-xl font-semibold group-hover:underline transition-colors truncate">
            {channel.username}
          </h3>
          {channel.verified && (
            <CheckCircle2 className="w-4 h-4 sm:w-5 sm:h-5 text-gray-600 dark:text-gray-400 flex-shrink-0" />
          )}
        </div>

        {channel.handle && (
          <p className="text-xs sm:text-sm text-gray-600 dark:text-gray-400 mb-1.5 sm:mb-2">
            @{channel.handle}
          </p>
        )}

        <div className="flex items-center gap-2 sm:gap-3 text-xs sm:text-sm text-gray-600 dark:text-gray-400 mb-2 sm:mb-3 flex-wrap">
          {channel.subscriberCount !== undefined && (
            <span className="flex items-center gap-1">
              <User className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
              {formatSubscribers(channel.subscriberCount)} subscribers
            </span>
          )}
          {channel.videoCount !== undefined && (
            <>
              <span>•</span>
              <span>{channel.videoCount} videos</span>
            </>
          )}
        </div>

        {channel.description && (
          <p className="hidden sm:block text-sm text-gray-600 dark:text-gray-400 line-clamp-2 mb-3">
            {channel.description}
          </p>
        )}

        <button className="px-3 sm:px-4 py-1.5 sm:py-2 text-sm bg-red-600 hover:bg-red-700 text-white rounded-full font-medium transition-colors">
          Subscribe
        </button>
      </div>
    </Link>
  )
}

/* ==================== LOADING SKELETON ==================== */
const SearchResultSkeleton = () => {
  return (
    <div className="flex flex-col sm:flex-row gap-3 sm:gap-4 p-2">
      <Skeleton className="w-full sm:w-80 h-48 sm:h-44 rounded-xl flex-shrink-0" />
      <div className="flex-1 space-y-3">
        <Skeleton className="h-5 sm:h-6 w-3/4" />
        <Skeleton className="h-3.5 sm:h-4 w-1/2" />
        <div className="flex items-center gap-2">
          <Skeleton className="w-5 h-5 sm:w-6 sm:h-6 rounded-full" />
          <Skeleton className="h-3.5 sm:h-4 w-32" />
        </div>
        <Skeleton className="hidden sm:block h-4 w-full" />
        <Skeleton className="hidden sm:block h-4 w-full" />
      </div>
    </div>
  )
}

export default SearchResultsPage
