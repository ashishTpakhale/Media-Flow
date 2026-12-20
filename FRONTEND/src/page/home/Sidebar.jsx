import { createElement } from "react"
import { Compass, History, Layers, ThumbsUp } from "lucide-react"
import { NavLink } from "react-router-dom"

const sections = [
  { label: "Browse", links: [
    { label: "Discover", to: "/", icon: Compass },
    { label: "Subscriptions", to: "/subscriptions", icon: Layers },
  ] },
  { label: "Library", links: [
    { label: "Watch history", to: "/feed/history", icon: History },
    { label: "Liked videos", to: "/liked-videos", icon: ThumbsUp },
  ] },
]

export default function Sidebar() {
  return (
    <nav className="mf-nav" aria-label="Main navigation">
      {sections.map(({ label, links }) => (
        <div className="mf-nav-section" key={label}>
          <p className="mf-overline">{label}</p>
          {links.map(({ label, to, icon }) => (
            <NavLink className="mf-nav-link" to={to} end key={to}>
              {createElement(icon, { size: 19, "aria-hidden": true })}
              <span>{label}</span>
            </NavLink>
          ))}
        </div>
      ))}
    </nav>
  )
}
