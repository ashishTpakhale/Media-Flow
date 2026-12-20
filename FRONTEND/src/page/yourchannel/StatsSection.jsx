import { Film, Users } from "lucide-react"
import { formatNumber } from "./formatters"

export default function StatsSection({ subscriberCount, videosCount }) {
  return (
    <dl className="mf-studio-stats">
      <div><dt><Users size={17} aria-hidden="true" /> Subscribers</dt><dd>{formatNumber(subscriberCount)}</dd></div>
      <div><dt><Film size={17} aria-hidden="true" /> Videos</dt><dd>{videosCount}</dd></div>
    </dl>
  )
}
