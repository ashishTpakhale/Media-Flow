import AuthShell from "./AuthShell"
import { LoginForm } from "./login-form"

export default function Signin() {
  return (
    <AuthShell title="Sign in" description="Pick up where you left off.">
      <LoginForm />
    </AuthShell>
  )
}
