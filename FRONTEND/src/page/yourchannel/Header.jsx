import Brand from "@/components/Brand"
import { Link } from "react-router-dom"
import { Info, Settings } from "lucide-react"
import { formatNumber } from "./formatters"

const Header = ({
  aboutData,
  subscriberCount,
  handleAboutClick,
  handleSettingsClick
}) => {
  return (
    <header className="mf-studio-header">
      <div className="mf-studio-bar">

        <Brand />
        <Link className="mf-button mf-button-primary" to="/upload">Upload video</Link>
      </div>
      <div className="mf-studio-profile">
        {/* Left: Profile Info */}
        <div className="flex items-center gap-4 min-w-0">
          <div className="w-12 h-12 rounded-full border border-zinc-700 bg-black overflow-hidden flex items-center justify-center font-semibold text-lg text-white shrink-0">
            {aboutData?.data?.avatarUrl ? (
              <img
                src={aboutData.data.avatarUrl}
                alt="Channel avatar"
                className="w-full h-full object-cover"
              />
            ) : (
              aboutData?.data?.displayName?.[0]?.toUpperCase() || "U"
            )}
          </div>

          <div className="leading-tight min-w-0">
            <h1 className="mf-workspace-title">
              {aboutData?.data?.displayName || "Your Channel"}
            </h1>
            <p className="text-sm text-zinc-400">
              {formatNumber(subscriberCount)} subscribers
            </p>
          </div>
        </div>

        {/* Right: Actions */}
        <div className="flex items-center gap-2">
          
          {/* About Button */}
          <button
            onClick={handleAboutClick}
            className="mf-studio-action"
            aria-label="About"
          >
            <Info className="w-4 h-4" />
            <span className="hidden sm:inline text-sm font-medium">About</span>
          </button>

          {/* Customize Button */}
          <button
            onClick={handleSettingsClick}
            className="mf-studio-action"
            aria-label="Customize Channel"
          >
            <Settings className="w-4 h-4" />
            <span className="hidden sm:inline text-sm font-medium">Customize</span>
          </button>
          
        </div>
      </div>
    </header>
  )
}

export default Header