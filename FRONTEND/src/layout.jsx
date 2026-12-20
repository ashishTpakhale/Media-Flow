import { Outlet, useLocation } from "react-router-dom"
import { Suspense, useEffect } from "react"
import Sidebar from "./page/home/Sidebar"
import Topbar from "./page/home/components/Topbar"
import { useTheme } from "./hooks/useTheme"

export default function Layout() {
  const { theme, toggleTheme } = useTheme()
  const { pathname, search } = useLocation()

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [pathname, search])

  return (
    <div className="mf-shell">
      <a className="mf-skip" href="#main-content">Skip to content</a>
      <Topbar darkMode={theme === "dark"} toggleDarkMode={toggleTheme} />
      <aside className="mf-sidebar"><Sidebar /></aside>
      <main className="mf-main" id="main-content" tabIndex={-1}>
        <Suspense fallback={<p className="mf-empty" role="status">Loading page…</p>}>
          <Outlet />
        </Suspense>
      </main>
    </div>
  )
}
