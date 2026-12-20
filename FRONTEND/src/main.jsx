import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import "./index.css";
import "./media-flow.css";
import Layout from "./layout";
import AuthWrapper from "./wrapper/AuthWrapper";
import Home from "./page/home/Home";
const Watch = lazy(() => import("./page/watch/Watch"));
const HistoryPage = lazy(() => import("./page/history/HistoryPage"));
const LikedVideos = lazy(() => import("./page/likedvideos/LikedVideos"));
const Subscriptions = lazy(() => import("./page/subscriptions/Subscriptions"));
const SearchResults = lazy(() => import("./page/searches/SearchResults"));
const SearchResultsPage = lazy(() => import("./page/searches/SearchContext"));
const ChannelPage = lazy(() => import("./page/yourchannel/channnel"));
const UploadPage = lazy(() => import("./page/videoUpload/UploadPage"));
const ChannelPageview = lazy(() => import("./page/viewchannel/channelpage"));
const Signin = lazy(() => import("./AUTH/Signin"));
const Signup = lazy(() => import("./AUTH/Signup"));
const VideoAnalyticsPage = lazy(() => import("./page/yourchannel/VideoAnalyticsPage"));
createRoot(document.getElementById("root")).render(
  <BrowserRouter>
    <Suspense fallback={<p className="mf-empty" role="status">Loading Media-Flow…</p>}>
      <Routes>
        {/* ================= PUBLIC ROUTES ================= */}
        <Route path="/signin" element={<Signin />} />
        <Route path="/signup" element={<Signup />} />
        {/* ================= PROTECTED ROUTES (NO LAYOUT) ================= */}
        <Route
          path="/channel"
          element={
            <AuthWrapper>
              <ChannelPage />
            </AuthWrapper>
          }
        />
        <Route
          path="/studio/analytics/video/:videoId"
          element={
            <AuthWrapper>
              <VideoAnalyticsPage />
            </AuthWrapper>
          }
        />
        {/* ================= ROUTES WITH LAYOUT ================= */}
        <Route element={<Layout />}>

          {/* Public with layout */}
          <Route path="/" element={<Home />} />
          <Route path="/videos/:id" element={<Watch />} />
          <Route path="/search" element={<SearchResults />} />
          <Route path="/results" element={<SearchResultsPage />} />
          {/* Protected with layout */}
          <Route
            path="/feed/history"
            element={
              <AuthWrapper>
                <HistoryPage />
              </AuthWrapper>
            }
          />
          <Route
            path="/liked-videos"
            element={
              <AuthWrapper>
                <LikedVideos />
              </AuthWrapper>
            }
          />
          <Route
            path="/subscriptions"
            element={
              <AuthWrapper>
                <Subscriptions />
              </AuthWrapper>
            }
          />
          <Route
            path="/upload"
            element={
              <AuthWrapper>
                <UploadPage />
              </AuthWrapper>
            }
          />
          <Route path="/channel/:channelId" element={<ChannelPageview />} />
        </Route>
      </Routes>
    </Suspense>
  </BrowserRouter>
);
