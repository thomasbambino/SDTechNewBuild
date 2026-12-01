import { useAuth } from "@/hooks/use-auth";
import { Redirect, Route } from "wouter";
import LoadingShell from "@/components/layout/LoadingShell";

export function ProtectedRoute({
  path,
  role,
  component: Component,
}: {
  path: string;
  role?: string;
  component: () => React.JSX.Element;
}) {
  const { user, isLoading } = useAuth();

  if (isLoading) {
    // Render a full layout skeleton instead of a blank spinner so the user
    // perceives the right page is on its way — no jarring blank-to-full
    // transition on every authed navigation.
    return (
      <Route path={path}>
        <LoadingShell />
      </Route>
    );
  }

  if (!user) {
    return (
      <Route path={path}>
        <Redirect to="/auth" />
      </Route>
    );
  }
  
  // Role-based access. "admin" is the gate for back-office routes and
  // "internal" users satisfy it (same back-office access, fewer destructive
  // powers — enforced per-action on the server).
  const isAdminLike = user.role === "admin" || user.role === "internal";
  const isAllowed =
    !role ||
    user.role === role ||
    (role === "admin" && isAdminLike);

  if (!isAllowed) {
    const redirectPath = isAdminLike ? "/admin" : "/client";
    return (
      <Route path={path}>
        <Redirect to={redirectPath} />
      </Route>
    );
  }

  return <Route path={path} component={Component} />;
}
