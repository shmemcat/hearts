import { lazy, Suspense } from "react";
import { Routes, Route } from "react-router-dom";
import { ThemeProvider } from "@/context/ThemeContext";
import { AuthProvider } from "@/context/AuthContext";
import { CardStyleProvider } from "@/context/CardStyleContext";
import { HardLevelProvider } from "@/context/HardLevelContext";
import { GearOverlay } from "@/components/SettingsGear";
import { TurnSoundProvider } from "@/context/TurnSoundContext";
import { SoundProvider } from "@/context/SoundContext";
import { MobileLayoutProvider } from "@/context/MobileLayoutContext";
import { ToastProvider } from "@/context/ToastContext";

import Home from "@/pages/index";

const User = lazy(() => import("@/pages/user"));
const About = lazy(() => import("@/pages/about"));
const Options = lazy(() => import("@/pages/options"));
const Profile = lazy(() => import("@/pages/profile"));
const Rules = lazy(() => import("@/pages/rules"));
const Register = lazy(() => import("@/pages/register"));
const ForgotPassword = lazy(() => import("@/pages/forgot-password"));
const ResetPassword = lazy(() => import("@/pages/reset-password"));
const VerifyEmail = lazy(() => import("@/pages/verify-email"));
const ResendVerification = lazy(() => import("@/pages/resend-verification"));
const CreateGame = lazy(() => import("@/pages/game/create"));
const JoinGame = lazy(() => import("@/pages/game/join"));
const PlayGame = lazy(() => import("@/pages/game/single-play"));
const LobbyPage = lazy(() => import("@/pages/game/lobby"));
const MultiPlayPage = lazy(() => import("@/pages/game/multi-play"));
const PlayMenu = lazy(() => import("@/pages/play"));
const Leaderboard = lazy(() => import("@/pages/leaderboard"));
const NotFound = lazy(() => import("@/pages/404"));

export default function App() {
   return (
      <ThemeProvider>
         <AuthProvider>
            <CardStyleProvider>
               <HardLevelProvider>
                  <TurnSoundProvider>
                     <SoundProvider>
                        <MobileLayoutProvider>
                           <ToastProvider>
                              <div style={{ position: "relative" }}>
                                 <Suspense fallback={null}>
                                    <Routes>
                                       <Route path="/" element={<Home />} />
                                       <Route path="/user" element={<User />} />
                                       <Route
                                          path="/about"
                                          element={<About />}
                                       />
                                       <Route
                                          path="/options"
                                          element={<Options />}
                                       />
                                       <Route
                                          path="/profile"
                                          element={<Profile />}
                                       />
                                       <Route
                                          path="/rules"
                                          element={<Rules />}
                                       />
                                       <Route
                                          path="/register"
                                          element={<Register />}
                                       />
                                       <Route
                                          path="/forgot-password"
                                          element={<ForgotPassword />}
                                       />
                                       <Route
                                          path="/reset-password"
                                          element={<ResetPassword />}
                                       />
                                       <Route
                                          path="/verify-email"
                                          element={<VerifyEmail />}
                                       />
                                       <Route
                                          path="/resend-verification"
                                          element={<ResendVerification />}
                                       />
                                       <Route
                                          path="/play"
                                          element={<PlayMenu />}
                                       />
                                       <Route
                                          path="/leaderboard"
                                          element={<Leaderboard />}
                                       />
                                       <Route
                                          path="/game/create"
                                          element={<CreateGame />}
                                       />
                                       <Route
                                          path="/game/join"
                                          element={<JoinGame />}
                                       />
                                       <Route
                                          path="/game/single-play"
                                          element={<PlayGame />}
                                       />
                                       <Route
                                          path="/game/lobby/:code"
                                          element={<LobbyPage />}
                                       />
                                       <Route
                                          path="/game/multi-play"
                                          element={<MultiPlayPage />}
                                       />
                                       <Route path="*" element={<NotFound />} />
                                    </Routes>
                                 </Suspense>
                                 <GearOverlay />
                              </div>
                           </ToastProvider>
                        </MobileLayoutProvider>
                     </SoundProvider>
                  </TurnSoundProvider>
               </HardLevelProvider>
            </CardStyleProvider>
         </AuthProvider>
      </ThemeProvider>
   );
}
