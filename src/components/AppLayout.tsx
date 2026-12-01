import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Link,
  NavLink,
  Outlet,
  useLocation,
  useNavigate,
  useNavigationType,
  useSearchParams,
} from "react-router-dom";
import {
  BarChart3,
  CalendarDays,
  ChevronRight,
  Cloud,
  LayoutGrid,
  LogOut,
  Mic,
  Plus,
  Search,
  Settings2,
  UserRound,
  WifiOff,
} from "lucide-react";
import { signOut } from "firebase/auth";
import { auth } from "../lib/firebase";
import Menu from "./Menu";
import PeopleDatalist from "./PeopleDatalist";
import { Brand } from "./UI";
import InstallApp from "./InstallApp";

const NAV = [
  { to: "/dashboard", label: "Übersicht", icon: LayoutGrid },
  { to: "/calendar", label: "Kalender", icon: CalendarDays },
  { to: "/usage", label: "Nutzung", icon: BarChart3 },
  { to: "/settings", label: "Einstellungen", icon: Settings2 },
];

const signOutNow = () => void signOut(auth).catch(() => {});

/**
 * The signed-in frame: a persistent rail on desktop, a bottom tab bar on a
 * phone, and one search field whose only state is the URL. Navigation lives
 * here so every screen keeps it, rather than each page re-deciding what the
 * header holds.
 */
export default function AppLayout({ setupPending = false }: { setupPending?: boolean }) {
  const [online, setOnline] = useState(navigator.onLine);
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType();
  const previousPath = useRef(location.pathname);
  const [params] = useSearchParams();
  const urlQuery = params.get("q") || "";
  const [query, setQuery] = useState(urlQuery);
  const onOverview = location.pathname === "/dashboard";
  const area = NAV.find(({ to }) => to === location.pathname)?.label ||
    (location.pathname === "/setup" ? "Verbindungen" : "Meeting");
  const user = auth.currentUser;

  useLayoutEffect(() => {
    // Search edits share a pathname and must keep the caret in their field.
    if (previousPath.current === location.pathname) return;
    previousPath.current = location.pathname;
    if (navigationType !== "POP") window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    document.getElementById("inhalt")?.focus({ preventScroll: true });
  }, [location.pathname, navigationType]);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  // The URL is the single source of truth for the query, so a result view can
  // be linked and the field can never disagree with the list beneath it.
  // Also on a route change: a query typed on the report page used to survive
  // into the overview, where the list was not actually filtered by it.
  useEffect(() => setQuery(urlQuery), [urlQuery, location.pathname]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      const search = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k";
      const record = event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.code === "KeyN";
      if (!search && !record) return;
      // A modal owns the keyboard while it is open.
      if (document.querySelector("dialog[open]")) return;
      const target = event.target as HTMLElement | null;
      // Never steal a key from a field, a menu or a contenteditable surface.
      if (
        target?.closest("input, textarea, select, [contenteditable=true], details[open]") ||
        target?.isContentEditable
      )
        return;
      if (search) {
        event.preventDefault();
        const field =
          document.querySelector<HTMLInputElement>(".topbar-search input");
        field?.focus();
        // Selected, so the shortcut starts a new search rather than appending.
        field?.select();
      } else if (record) {
        event.preventDefault();
        navigate("/record?new=1");
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navigate]);

  const target = (value: string) =>
    value ? `/dashboard?q=${encodeURIComponent(value)}` : "/dashboard";

  return (
    <div className="app">
      {/* Eight nav stops before the content is a lot to tab past. */}
      <a className="skip-link no-print" href="#inhalt">
        Zum Inhalt springen
      </a>
      <aside className="rail no-print">
        <Brand />
        <Link
          to="/record?new=1"
          className="rail-record"
          title="Neues Meeting (Alt+N)"
          aria-keyshortcuts="Alt+n"
        >
          <Mic size={17} />
          Meeting aufnehmen
        </Link>
        <p className="rail-label">Arbeitsbereich</p>
        <nav className="rail-nav" aria-label="Bereiche">
          {NAV.map(({ to, label, icon: Icon }) => (
            <NavLink key={to} to={to}>
              <Icon size={17} />
              {label}
            </NavLink>
          ))}
        </nav>
        <div className="rail-foot">
          <Link to="/settings" className="rail-account">
            <span className="avatar" aria-hidden="true">
              {user?.photoURL ? (
                <img src={user.photoURL} alt="" width={30} height={30} />
              ) : (
                <UserRound size={16} />
              )}
            </span>
            <span>
              <strong>{user?.displayName || "Angemeldet"}</strong>
              <small>{user?.email || ""}</small>
            </span>
          </Link>
          <p className="rail-note">
            <Cloud size={13} /> Dateien in deinem Drive oder OneDrive
          </p>
        </div>
      </aside>

      <div className="app-main">
        <header className="topbar no-print">
          <Brand className="topbar-brand" />
          <div className="workspace-path" aria-label="Aktueller Bereich">
            <span>Arbeitsbereich</span>
            <ChevronRight size={12} aria-hidden="true" />
            <strong>{area}</strong>
          </div>
          <form
            className="topbar-search"
            role="search"
            onSubmit={(event) => {
              event.preventDefault();
              // On the overview the list is already filtered, so pushing the
              // same URL would only give Back nothing to do.
              if (onOverview) event.currentTarget.querySelector("input")?.blur();
              else navigate(target(query.trim()));
            }}
          >
            <label>
              <Search size={16} />
              <input
                type="search"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  // Filtering as you type is only meaningful where the results
                  // are; elsewhere it would yank you off the page mid-word.
                  if (onOverview)
                    navigate(target(event.target.value), { replace: true });
                }}
                placeholder="Meetings durchsuchen …"
                aria-label="Meetings durchsuchen (Strg/⌘+K)"
                aria-keyshortcuts="Control+k Meta+k"
              />
              <kbd aria-hidden="true">⌘/Strg K</kbd>
            </label>
          </form>
          <Menu title="Konto" icon={<UserRound size={18} />}>
            <p className="menu-head">
              <strong>{user?.displayName || "Angemeldet"}</strong>
              <small>{user?.email || ""}</small>
            </p>
            <Link to="/settings">
              <Settings2 size={16} /> Einstellungen
            </Link>
            <button onClick={signOutNow}>
              <LogOut size={16} /> Abmelden
            </button>
          </Menu>
        </header>

        {/* Do not flash an install prompt while the overview redirects to setup. */}
        {(!onOverview || !setupPending) && <InstallApp signedIn />}

        {!online && (
          <div className="offline no-print">
            <WifiOff size={16} /> Offline · Lokale Entwürfe sind verfügbar.
            Analyse und Cloud-Speichern benötigen Internet.
          </div>
        )}
        <main className={`page${location.pathname.startsWith("/report/") ? " is-report" : ""}`} id="inhalt" tabIndex={-1}>
          <Outlet />
        </main>
        <PeopleDatalist />
      </div>

      <nav className="tabbar no-print" aria-label="Bereiche">
        {NAV.map(({ to, label, icon: Icon }) => (
          <NavLink key={to} to={to}>
            <Icon size={19} />
            {label}
          </NavLink>
        ))}
        <Link to="/record?new=1" className="tabbar-record">
          <Plus size={19} />
          Aufnehmen
        </Link>
      </nav>
    </div>
  );
}
