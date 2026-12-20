import AuthShell from "./AuthShell"
import { SignupForm } from "./signup-form"

export default function Signup() {
  return (
    <AuthShell title="Create an account" description="Follow channels, save your favorites, and share videos.">
      <SignupForm />
    </AuthShell>
  )
}
