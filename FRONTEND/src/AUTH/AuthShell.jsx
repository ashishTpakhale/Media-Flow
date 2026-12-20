import Brand from "@/components/Brand"

export default function AuthShell({ children, title, description }) {
  return (
    <main className="mf-auth">
      <div className="mf-auth-art" aria-hidden="true">
        <img src="/media-flow.svg" alt="" />
        <div className="mf-signal-art">
          <div className="mf-signal-frame"><i /><i /><i /><i /><i /><i /><i /></div>
        </div>
      </div>
      <div className="mf-auth-content">
        <Brand />
        <div className="mf-auth-form">
          <header className="mf-page-heading"><h1>{title}</h1><p>{description}</p></header>
          {children}
        </div>
      </div>
    </main>
  )
}
