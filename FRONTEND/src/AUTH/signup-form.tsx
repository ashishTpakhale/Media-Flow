import { useState } from "react"
import { Link, useNavigate } from "react-router-dom"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { API_BASE_URL } from "../../config/config"

const fields = [
  { id: "displayName", label: "Full name", type: "text", autoComplete: "name" },
  { id: "username", label: "Username", type: "text", autoComplete: "username", required: true },
  { id: "email", label: "Email", type: "email", autoComplete: "email", required: true },
  { id: "password", label: "Password", type: "password", autoComplete: "new-password", required: true },
  { id: "confirmPassword", label: "Confirm password", type: "password", autoComplete: "new-password", required: true },
] as const

export function SignupForm() {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const navigate = useNavigate()

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setError("")
    const form = new FormData(event.currentTarget)
    if (form.get("password") !== form.get("confirmPassword")) {
      setError("Passwords do not match.")
      return
    }
    form.delete("confirmPassword")
    setLoading(true)
    try {
      const response = await fetch(`${API_BASE_URL}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.fromEntries(form)),
      })
      const data = await response.json()
      if (!response.ok) {
        setError(data.message || "Registration failed.")
        return
      }
      navigate("/signin", { state: { registered: true } })
    } catch {
      setError("Couldn’t reach the server. Try again.")
    } finally {
      setLoading(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="mf-form">
      <FieldGroup>
        {fields.map(field => (
          <Field key={field.id}>
            <FieldLabel htmlFor={field.id}>{field.label}</FieldLabel>
            <Input id={field.id} name={field.id} type={field.type} autoComplete={field.autoComplete}
              required={"required" in field && field.required} />
          </Field>
        ))}
        {error && <p className="mf-form-error" role="alert">{error}</p>}
        <button type="submit" className="mf-button mf-button-primary" disabled={loading}>
          {loading ? "Creating account…" : "Create account"}
        </button>
      </FieldGroup>
      <p className="mf-auth-switch">Already have an account? <Link to="/signin">Sign in</Link></p>
    </form>
  )
}
