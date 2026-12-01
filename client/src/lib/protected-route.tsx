import { useAuth } from "@/hooks/use-auth";
import { Redirect, Route } from "wouter";
import LoadingShell from "@/components/layout/LoadingShell";
import { useDelayedLoading } from "@/hooks/use-delayed-loading";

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
  // Only show the shell if auth takes >300ms — fast resolves skip it
  // entirely so the skeleton never flashes on the screen.
  const showShell = useDelayedLoading(isLoading);

  if (isLoading) {
    return (
      <Route path={path}>
        {showShell ? <LoadingShell /> : null}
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
