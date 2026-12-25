import { mountApp, Toaster } from "@max-health-inc/shared-ui"
import App from "./App"

mountApp(
  <>
    <App />
    <Toaster theme="system" />
  </>
)
