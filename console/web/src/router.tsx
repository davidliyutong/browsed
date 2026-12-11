import { lazy, Suspense, type ReactNode } from "react";
import { createBrowserRouter, Navigate, Outlet, useLocation } from "react-router";
import { Loader } from "@cloudflare/kumo";
import { AppLinkProvider } from "@/components/AppLink";
import { AppShell } from "@/components/AppShell";
import { useSession } from "@/lib/session";
import { SetupPage } from "@/pages/Setup";
import { LoginPage } from "@/pages/Login";
import { BrowsersPage } from "@/pages/Browsers";
import { AccountPage } from "@/pages/Account";
import { NotFoundPage } from "@/pages/NotFound";
import { RouteError } from "@/pages/RouteError";

const BrowserWorkspacePage = lazy(() =>
  import("@/pages/workspace/BrowserWorkspace").then((m) => ({ default: m.BrowserWorkspacePage })),
);
const OverviewPage = lazy(() =>
  import("@/pages/admin/Overview").then((m) => ({ default: m.OverviewPage })),
);
const AdminBrowsersPage = lazy(() =>
  import("@/pages/admin/AdminBrowsers").then((m) => ({ default: m.AdminBrowsersPage })),
);
const UsersPage = lazy(() =>
  import("@/pages/admin/Users").then((m) => ({ default: m.UsersPage })),
);
const AdminSettingsPage = lazy(() =>
  import("@/pages/admin/AdminSettings").then((m) => ({ default: m.AdminSettingsPage })),
);

function Root() {
  const { info } = useSession();
  const { pathname } = useLocation();
  if (info.setup_required && pathname !== "/setup") {
    return <Navigate to="/setup" replace />;
  }
  return (
    <AppLinkProvider>
      <Outlet />
    </AppLinkProvider>
  );
}

function RequireAuth({ children }: { children: ReactNode }) {
  const { user, mfaPending } = useSession();
  const loc = useLocation();
  if (!user) {
    const redirect = encodeURIComponent(loc.pathname + loc.search);
    return <Navigate to={`/login?redirect=${redirect}${mfaPending ? "&mfa=1" : ""}`} replace />;
  }
  return <>{children}</>;
}

function RequireAdmin({ children }: { children: ReactNode }) {
  const { user } = useSession();
  if (user?.role !== "admin") return <Navigate to="/browsers" replace />;
  return <>{children}</>;
}

const spinner = (
  <div className="flex h-64 items-center justify-center text-kumo-subtle">
    <Loader size={20} />
  </div>
);

const fullSpinner = (
  <div className="flex h-svh items-center justify-center bg-kumo-canvas text-kumo-subtle">
    <Loader size={24} />
  </div>
);

export const router = createBrowserRouter([
  {
    element: <Root />,
    errorElement: <RouteError />,
    children: [
      { path: "/setup", element: <SetupPage /> },
      { path: "/login", element: <LoginPage /> },
      {
        path: "/browsers/:id",
        element: (
          <RequireAuth>
            <Suspense fallback={fullSpinner}>
              <BrowserWorkspacePage />
            </Suspense>
          </RequireAuth>
        ),
      },
      {
        element: (
          <RequireAuth>
            <AppShell />
          </RequireAuth>
        ),
        children: [
          { path: "/", element: <Navigate to="/browsers" replace /> },
          { path: "/browsers", element: <BrowsersPage /> },
          { path: "/account", element: <AccountPage /> },
          {
            path: "/admin",
            element: (
              <RequireAdmin>
                <Suspense fallback={spinner}>
                  <Outlet />
                </Suspense>
              </RequireAdmin>
            ),
            children: [
              { index: true, element: <OverviewPage /> },
              { path: "browsers", element: <AdminBrowsersPage /> },
              { path: "users", element: <UsersPage /> },
              { path: "settings", element: <AdminSettingsPage /> },
            ],
          },
          { path: "*", element: <NotFoundPage /> },
        ],
      },
    ],
  },
]);
