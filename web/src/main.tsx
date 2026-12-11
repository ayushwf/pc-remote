import '@fontsource-variable/inter/wght.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { AppRoutes } from './App.tsx';
import { installTapHaptics } from './lib/haptics.ts';
import { AppProviders, createServices } from './state/app.tsx';
import './styles/theme.css';
import './styles/base.css';
import './styles/components.css';
import './styles/pages.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

installTapHaptics();

createRoot(root).render(
  <StrictMode>
    <AppProviders services={createServices()}>
      <BrowserRouter>
        <AppRoutes />
      </BrowserRouter>
    </AppProviders>
  </StrictMode>,
);
