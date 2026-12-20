import { Link } from "react-router-dom"

export default function Brand() {
  return (
    <Link className="mf-brand" to="/" aria-label="Media-Flow home">
      <img src="/media-flow.svg" width="32" height="32" alt="" />
      <span>Media<span className="mf-brand-accent">-</span>Flow</span>
    </Link>
  )
}
