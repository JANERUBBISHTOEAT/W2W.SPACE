import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useLocation, useNavigation } from "react-router";

type CapturePage = (pathname?: string) => () => boolean;
const PageNavigation = createContext<CapturePage | null>(null);
const useRouteEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function PageNavigationProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigation = useNavigation();
  const active = useRef<typeof location | null>(null);
  useRouteEffect(() => {
    active.current = navigation.location ? null : location;
    return () => { active.current = null; };
  }, [location, navigation.location]);

  // A notification action can start on a later page, after its owner unmounted.
  const capture = useCallback<CapturePage>((pathname) => {
    const origin = active.current;
    return () => origin !== null && active.current === origin && (pathname === undefined || origin.pathname === pathname);
  }, []);
  return <PageNavigation.Provider value={capture}>{children}</PageNavigation.Provider>;
}

export function usePageNavigation() {
  const capture = useContext(PageNavigation);
  if (!capture) throw new Error("Page navigation requires the route provider.");
  return capture;
}
