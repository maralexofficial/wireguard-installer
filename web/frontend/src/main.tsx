import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./App";
import { i18nReady } from "./lib/i18n";
import { applyStoredSpinnerColor } from "./lib/spinnerColor";
import "./index.css";

function renderApp() {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </StrictMode>,
  );
}

// Wait for the translations of the active language before the
// first render: with the lazy backend and useSuspense: false,
// rendering immediately paints raw translation keys on a cold
// load. init resolving means every namespace of the active
// language is loaded. Render anyway if init somehow rejects,
// so a translation failure can never blank the whole app.
// Paint the cached spinner color before the first render, so
// the first loading state already uses the configured color;
// /api/branding then confirms or corrects it (0.2.21).
applyStoredSpinnerColor();
void i18nReady.then(renderApp, renderApp);
