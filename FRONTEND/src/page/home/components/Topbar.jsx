import { ArrowUpRight, ChevronDown, Clock, Moon, Plus, Search, Sun, UserRound, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Link, useNavigate } from "react-router-dom"
import Brand from "@/components/Brand"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { clearSession, getSessionUser } from "../../../lib/session"
import {
  getSearchHistory, addSearchToHistory, deleteSearchFromHistory, clearSearchHistory,
} from "../../searches/searchHistory"

function VideoSearch() {
  const navigate = useNavigate()
  const form = useRef(null)
  const input = useRef(null)
  const [query, setQuery] = useState("")
  const [open, setOpen] = useState(false)
  const [history, setHistory] = useState(getSearchHistory)

  useEffect(() => {
    const dismiss = (event) => {
      if (!form.current?.contains(event.target)) setOpen(false)
    }
    const shortcut = (event) => {
      if (event.key !== "/" || event.altKey || event.ctrlKey || event.metaKey ||
          event.defaultPrevented || event.target.closest?.("input, textarea, select, [contenteditable], [role='dialog']")) return
      event.preventDefault()
      input.current?.focus()
    }
    document.addEventListener("pointerdown", dismiss)
    document.addEventListener("keydown", shortcut)
    return () => {
      document.removeEventListener("pointerdown", dismiss)
      document.removeEventListener("keydown", shortcut)
    }
  }, [])

  const search = (value) => {
    const term = value.trim()
    if (!term) return
    setHistory(addSearchToHistory(term))
    setOpen(false)
    setQuery("")
    navigate(`/results?q=${encodeURIComponent(term)}`)
  }

  return (
    <form
      className="mf-search" role="search" ref={form}
      onSubmit={(event) => { event.preventDefault(); search(query) }}
      onKeyDown={(event) => { if (event.key === "Escape") { setOpen(false); input.current?.focus() } }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
    >
      <button type="submit" aria-label="Search" className="mf-search-submit"><Search size={18} /></button>
      <input ref={input} type="search" value={query} onFocus={() => setOpen(true)}
        onChange={(event) => { setQuery(event.target.value); setOpen(true) }}
        placeholder="Search videos or channels" aria-label="Search videos or channels"
        aria-keyshortcuts="/" autoComplete="off" />
      <kbd aria-hidden="true">/</kbd>
      {open && !query.trim() && history.length > 0 && (
        <div className="mf-search-history">
          <div className="mf-search-history-header">
            <span>Recent searches</span>
            <button type="button" onClick={() => { setHistory(clearSearchHistory()); input.current?.focus() }}>Clear all</button>
          </div>
          {history.map(({ query: term }) => (
            <div className="mf-search-history-row" key={term}>
              <button type="button" onClick={() => search(term)}><Clock size={16} aria-hidden="true" /><span>{term}</span></button>
              <button type="button" aria-label={`Remove ${term} from search history`}
                onClick={() => { setHistory(deleteSearchFromHistory(term)); input.current?.focus() }}><X size={16} /></button>
            </div>
          ))}
        </div>
      )}
    </form>
  )
}

export default function Topbar({ darkMode, toggleDarkMode }) {
  const navigate = useNavigate()
  const user = getSessionUser()
  const ModeIcon = darkMode ? Sun : Moon
  const modeLabel = darkMode ? "Switch to light mode" : "Switch to dark mode"

  return (
    <header className="mf-topbar">
      <Brand />
      <VideoSearch />
      <div className="mf-topbar-actions">
        <button type="button" className="mf-icon mf-theme-button" aria-label={modeLabel} title={modeLabel} onClick={toggleDarkMode}>
          <ModeIcon size={18} />
        </button>
        <Link className="mf-button mf-button-primary mf-upload" to="/upload" aria-label="Upload video">
          <Plus size={18} aria-hidden="true" /><span>Upload</span>
        </Link>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="mf-account" aria-label="Account menu">
              {user ? (
                <Avatar className="size-8">
                  <AvatarImage src={user.avatarUrl} />
                  <AvatarFallback>{(user.displayName || user.username || "U")[0].toUpperCase()}</AvatarFallback>
                </Avatar>
              ) : <UserRound size={18} aria-hidden="true" />}
              <ChevronDown className="mf-account-chevron" size={13} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            {user && <>
              <DropdownMenuLabel>{user.displayName || user.username}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild><Link to="/channel">Your channel <ArrowUpRight className="ml-auto" /></Link></DropdownMenuItem>
            </>}
            <DropdownMenuItem onSelect={toggleDarkMode}>{modeLabel}</DropdownMenuItem>
            <DropdownMenuSeparator />
            {user ? (
              <DropdownMenuItem onSelect={() => { clearSession(); navigate("/signin", { replace: true }) }}>Sign out</DropdownMenuItem>
            ) : <DropdownMenuItem asChild><Link to="/signin">Sign in</Link></DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  )
}
