import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { useEffect, useState } from "react";
import { getSessionToken, tokenClaims, clearSession } from "../lib/session";
import { API_BASE_URL } from "../../config/config";

const AuthWrapper = ({ children }) => {
  const navigate = useNavigate();
  const location = useLocation();
  const token = getSessionToken();
  const [verified, setVerified] = useState(null);
  const [failed, setFailed] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const destination = location.pathname + location.search + location.hash;

  useEffect(() => {
    if (!token) { clearSession(); return; }
    const controller = new AbortController();
    const signOut = () => {
      if (localStorage.getItem("token") !== token) return;
      clearSession();
      navigate("/signin", { replace: true, state: { from: destination } });
    };
    const timer = setTimeout(signOut, Math.min(tokenClaims(token).exp * 1000 - Date.now(), 2147483647));
    fetch(API_BASE_URL + "/aboutme", {
      headers: { Authorization: "Bearer " + token }, signal: controller.signal,
    }).then(response => {
      if (controller.signal.aborted) return;
      if ([401, 404].includes(response.status)) signOut();
      else if (response.ok) { setVerified(token); setFailed(null); }
      else setFailed(token);
    }).catch(() => { if (!controller.signal.aborted) setFailed(token); });
    const onStorage = () => { if (!getSessionToken()) navigate("/signin", { replace: true, state: { from: destination } }); };
    window.addEventListener("storage", onStorage);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("storage", onStorage);
    };
  }, [token, destination, navigate, attempt]);

  if (!token) return <Navigate to="/signin" replace state={{ from: destination }} />;
  if (verified !== token) return <div className="p-8 text-center">
    {failed === token ? <><p>Unable to verify your session.</p><button onClick={() => { setFailed(null); setAttempt(n => n + 1); }}
      className="mt-3 underline">Try again</button></> : <p>Checking your session...</p>}
  </div>;
  return children;
};

export default AuthWrapper;
