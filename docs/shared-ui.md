# Shared UI Library

`@max-health-inc/shared-ui` is a React component library for SMART apps, used by the admin UI and the Patient Picker. It lives in a [separate repository](https://github.com/Max-Health-Inc/shared-ui) and is published to GitHub Packages.

## Installation

Apps depend on it under its own name, as `packages/patient-picker` and the admin UI do:

```json
"@max-health-inc/shared-ui": "^0.98.0"
```

GitHub Packages needs a token even to read, so `bunfig.toml` maps the `@max-health-inc` scope to it and reads `$GH_PACKAGES_TOKEN` (locally `export GH_PACKAGES_TOKEN=$(gh auth token)`).

## SmartAppShell

The primary component. It renders every SMART sign-in state (loading, callback, sign-in landing, session expired, error) and the authenticated layout, so an app supplies only its content.

```tsx
import { SmartAppShell } from "@max-health-inc/shared-ui"
import { smartAuth } from "@/lib/smart-auth"
import { Heart } from "lucide-react"

export default function App() {
  return (
    <SmartAppShell
      smartAuth={smartAuth}
      header={{ title: "My App", icon: Heart }}
      title="My App"
      description="Sign in to access your health records."
      icon={Heart}
      maxWidth="max-w-5xl"
    >
      <Dashboard />
    </SmartAppShell>
  )
}
```

### Props

| Prop | Type | Description |
|------|------|-------------|
| `smartAuth` | `SmartAuthLike` | The SmartAuth instance (from `createSmartAuth`) |
| `hookOptions` | `Omit<UseSmartAuthOptions, "smartAuth">` | Options passed to `useSmartAuth` (e.g., `ehrLaunch`, `skip`, `onAuthenticated`, `startAuth`) |
| `header` | `Omit<AppHeaderProps, "authenticated" \| "onSignOut" \| "onSwitchPatient" \| "userName" \| "accountUrl">` | Props for the `AppHeader` (title, icon, maxWidth, children); the shell supplies the user name and account link |
| `accountUrl` | `string` | Account management URL the signed-in identity links to (default: `VITE_ACCOUNT_URL`) |
| `title` | `string` | Title on the unauthenticated landing screen |
| `description` | `string` | Description on the unauthenticated landing screen |
| `icon` | `LucideIcon \| ComponentType<{ className?: string }>` | Fallback icon when no branding logo is set |
| `maxWidth` | `string` | Tailwind max-width class (default: `"max-w-5xl"`) |
| `children` | `ReactNode` | Content rendered when authenticated |
| `wrapper` | `(children: ReactNode) => ReactNode` | Wrap the entire shell (e.g., `ModalStackProvider`, i18n provider) |
| `renderLoading` | `(state) => ReactNode` | Override loading/callback state |
| `renderError` | `(error, retry) => ReactNode` | Override error state |
| `renderUnauthenticated` | `(login, pending) => ReactNode` | Override unauthenticated state |
| `renderSessionExpired` | `(error, login) => ReactNode` | Override session-expired state |
| `switchPatient` | `boolean` | Offer a Switch Patient button to a practitioner on a standalone launch holding `launch/patient` (default: `false`) |
| `fullBleed` | `boolean` | Render the signed-in app without the header and padded column |
| `t` | `TFn` | The app's translate function; strings fall back to the package's own catalogue |

### Advanced Usage

**With wrapper (ModalStack, i18n):**

```tsx
<SmartAppShell
  smartAuth={smartAuth}
  header={{ title: "My App", icon: ShieldCheck, maxWidth: "max-w-4xl" }}
  title="My App"
  description="Sign in to manage your settings."
  icon={ShieldCheck}
  maxWidth="max-w-4xl"
  wrapper={(children) => <ModalStackProvider>{children}</ModalStackProvider>}
>
  <Dashboard />
</SmartAppShell>
```

**With onAuthenticated callback:**

<!-- doccheck: skip — JSX usage sketch with an elided prop list -->
```tsx
const [launchMode, setLaunchMode] = useState<LaunchMode>("standalone")
const onAuthenticated = useCallback(() => setLaunchMode(smartAuth.getLaunchMode()), [])

<SmartAppShell
  smartAuth={smartAuth}
  hookOptions={{ onAuthenticated, startAuth: () => smartAuth.startStandaloneLaunch() }}
  header={{ title: "My App", icon: FileCheck, children: <LaunchBadge mode={launchMode} /> }}
  ...
>
  <Dashboard launchMode={launchMode} />
</SmartAppShell>
```

## Exported Components

| Component | Description |
|-----------|-------------|
| `SmartAppShell` | Full auth state machine + layout shell |
| `AppHeader` | Top navigation bar with title, icon, sign-out |
| `Button` | Primary button with variants |
| `Card`, `CardHeader`, etc. | Card layout primitives |
| `Badge` | Status badges |
| `Input`, `Label`, `Select` | Form controls |
| `Tabs`, `ResponsiveTabsList` | Tab navigation |
| `Dialog` | Modal dialogs |
| `Table` | Data tables |
| `Spinner` | Loading indicator |
| `PageHeader` | Page title with breadcrumb |
| `FilterToolbar` | Filter bar for lists |
| `StatCard` | Dashboard statistic cards |
| `Toaster` | Toast notifications (sonner) |
| `ErrorBoundary` | React error boundary |
| `ScrollArea` | Custom scrollbar |
| `Progress` | Progress bar |
| `Tooltip` | Hover tooltips |
| `DropdownMenu` | Context menus |
| `Separator` | Visual separator |

## Hooks

| Hook | Description |
|------|-------------|
| `useSmartAuth` | Full SMART auth state machine (loading → unauthenticated → callback → authenticated) |
| `useBranding` | Fetches organization branding (logo, colors) from the backend |
| `useModalLayer` / `useLayerZIndex` | Z-index management for stacked modals |

## Utilities

| Export | Description |
|--------|-------------|
| `cn()` | Tailwind class merging (clsx + tailwind-merge) |
| `createSmartAuth()` | Create a SmartAuth instance from config |
| `createSmartAppConfig()` | Build SMART app config from the app's own `import.meta.env` (passed as `env`) |
| `buildFhirBaseUrl()` | Construct the proxied FHIR base URL |
| `formatHumanName()` | Format FHIR HumanName to display string |
| `onAuthError()` / `reportAuthError()` | Auth error handling utilities |
| `createAuthFetch()` | Fetch wrapper that attaches Bearer token |
| `CHART_COLORS` | Consistent chart color palette |

## Tailwind Integration

Each app's `index.css` must include:

```css
@source "../node_modules/@max-health-inc/shared-ui/src";
@import "@max-health-inc/shared-ui/theme.css";
```

- `@source` tells Tailwind to scan shared-ui source for utility classes
- `@import` brings in the MaxHealth design system CSS variables (colors, radii, etc.)

The shared-ui `exports` field exposes `"./src/*": "./src/*"` specifically for this Tailwind scanning use case.

## Creating a New SMART App

An app inside the Proxy Smart org that wants the shared components:

1. Scaffold a Vite + React app
2. Update `package.json` (name, port)
3. Add the `@max-health-inc/shared-ui` dependency
4. Set up `index.css` with `@source` and `@import`
5. Create `lib/smart-auth.ts` using `createSmartAuth()`
6. Use `SmartAppShell` in `App.tsx`
7. Register the app in Proxy Smart admin
