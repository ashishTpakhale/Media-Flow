import { Link, useLocation, useNavigate } from "react-router-dom"
import { useState } from "react"
import axios from "axios"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { returnPath, clearSession } from "../lib/session"
import { API_BASE_URL } from "../../config/config"

export function LoginForm() {
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const navigate = useNavigate()
  const location = useLocation()

  const handleLogin = async (event: React.FormEvent) => {
    event.preventDefault()
    setLoading(true)
    setError("")
    try {
      const { data: { user, token } } = await axios.post(`${API_BASE_URL}/login`, { email, password })
      if (!token || !user) {
        setError("Invalid login response.")
        return
      }
      clearSession()
      localStorage.setItem("token", token)
      localStorage.setItem("user", JSON.stringify(user))
      navigate(returnPath(location.state?.from), { replace: true })
    } catch (error) {
      setError((axios.isAxiosError(error) && error.response?.data?.message) || "Couldn’t sign in. Try again.")
    } finally {
      setLoading(false)
    }
  }

  return (
    <form onSubmit={handleLogin} className="mf-form">
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="email">Email</FieldLabel>
          <Input id="email" type="email" autoComplete="email" required value={email}
            onChange={event => setEmail(event.target.value)} />
        </Field>
        <Field>
          <FieldLabel htmlFor="password">Password</FieldLabel>
          <Input id="password" type="password" autoComplete="current-password" required value={password}
            onChange={event => setPassword(event.target.value)} />
        </Field>
        {error && <p className="mf-form-error" role="alert">{error}</p>}
        {location.state?.registered && !error && <p role="status">Account created. Sign in to continue.</p>}
        <button type="submit" className="mf-button mf-button-primary" disabled={loading}>
          {loading ? "Signing in…" : "Sign in"}
        </button>
      </FieldGroup>
      <p className="mf-auth-switch">New to Media-Flow? <Link to="/signup">Create an account</Link></p>
    </form>
  )
}
