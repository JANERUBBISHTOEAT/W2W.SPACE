import { useEffect, useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate, useNavigation } from "react-router";
import { toast } from "sonner";

const useRouteEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function useRestoredShare() {
  const location = useLocation();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const active = useRef<typeof location | null>(null);
  useRouteEffect(() => {
    active.current = navigation.location ? null : location;
    return () => { active.current = null; };
  }, [location, navigation.location]);

  return (path: string, message: string, level: "success" | "warning" = "success") => {
    const open = () => { void navigate(path); };
    if (active.current === location) {
      toast[level](message);
      open();
      return true;
    }
    toast[level](message, { action: { label: "Open new share", onClick: open } });
    return false;
  };
}
