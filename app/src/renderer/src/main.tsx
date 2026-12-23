import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import '@xyflow/react/dist/style.css';
import './styles/app.css';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createQueryClient } from './lib/api';
import { applyAppearance } from './lib/appearance';
import { followEngineStatus } from './lib/engine';
import { followAuth } from './lib/auth';
import { followSetupProgress } from './lib/setup';
import { router } from './router';

applyAppearance();
const queryClient = createQueryClient();
// Whenever the engine (re)starts, everything shown may be stale.
followEngineStatus(() => void queryClient.invalidateQueries());
// When an install ends (done, paused, failed), what setup shows and the models may have changed.
followSetupProgress(() => void queryClient.invalidateQueries({ queryKey: ['setup'] }));
// The account view is pushed by the main process (sign-in, checks, sign-out).
followAuth(queryClient);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
